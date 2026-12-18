import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import {
  RekognitionClient,
  CompareFacesCommand,
  DetectFacesCommand,
  DetectTextCommand
} from "npm:@aws-sdk/client-rekognition";

const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("MIMI_CORS_ALLOW_ORIGIN") || "https://mimigo.com.ar",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id, x-request-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

type SupabaseAdmin = any;

const BUCKET = "customer-verification-documents";
const MAX_BYTES = 8 * 1024 * 1024;
const REKOGNITION_TIMEOUT_MS = 12000;
const EVIDENCE_TYPES = new Set(["dni_front", "dni_back", "selfie", "liveness_frame"]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function fail(error: string, status = 400, details: unknown = null) {
  return json({ ok: false, error, details }, status);
}

function correlationId(req: Request) {
  return req.headers.get("x-correlation-id") || req.headers.get("x-request-id") || crypto.randomUUID();
}

function normalizeAction(value: unknown) {
  return String(value ?? "status").trim().toLowerCase();
}

function evidenceType(value: unknown) {
  const type = String(value ?? "").trim().toLowerCase();
  return EVIDENCE_TYPES.has(type) ? type : "";
}

function extensionForMime(mime: string) {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

function sniffImageMime(bytes: Uint8Array) {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45) return "image/webp";
  return null;
}

function assertImage(bytes: Uint8Array, label: string) {
  if (!bytes.length) throw new Error(`${label}_empty`);
  if (bytes.length > MAX_BYTES) throw new Error(`${label}_too_large`);
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error(`${label}_invalid_image`);
  return mime;
}

function clamp(value: number, min = 0, max = 100) {
  return Math.max(min, Math.min(max, value));
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label}_timeout`)), timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function normalizeDocumentNumber(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 11) return null;
  return digits;
}

function maskedDocument(value: string | null) {
  if (!value) return null;
  return `***${value.slice(-4)}`;
}

function parseDniOcr(ocrText: string) {
  const dniMatch = ocrText.match(/\b(\d{1,2})[.\s]?(\d{3})[.\s]?(\d{3})\b/);
  const documentNumber = dniMatch ? `${dniMatch[1]}${dniMatch[2]}${dniMatch[3]}` : null;
  const lines = ocrText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const nameLine = lines.find((line) => /^[A-ZÁÉÍÓÚÑÜ\s]{6,70}$/.test(line) && !/\d/.test(line)) ?? null;
  return { documentNumber: normalizeDocumentNumber(documentNumber), nameHint: nameLine };
}

function safeErrorCode(error: unknown) {
  const message = error instanceof Error ? error.message : String(error ?? "unknown");
  if (/timeout/i.test(message)) return "aws_timeout";
  if (/credentials|access.?key|secret|signature|security token/i.test(message)) return "aws_credentials_unavailable";
  if (/network|fetch|socket|dns|temporarily unavailable/i.test(message)) return "aws_network_unavailable";
  if (/invalid_image|empty|too_large/i.test(message)) return message.replace(/[^a-z0-9_]/gi, "_").slice(0, 80);
  return "aws_verification_unavailable";
}

async function requireUser(admin: SupabaseAdmin, req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false as const, response: fail("AUTH_REQUIRED", 401) };
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user?.id) return { ok: false as const, response: fail("AUTH_INVALID", 401) };
  return { ok: true as const, user: data.user };
}

async function ensureOpenRequest(admin: SupabaseAdmin, userId: string, reason = "voluntary_trust_upgrade") {
  const { data: existing, error: existingError } = await admin
    .from("customer_verification_requests")
    .select("*")
    .eq("user_id", userId)
    .in("status", ["requested", "submitted", "processing", "manual_review", "cooldown"])
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) return existing;

  const { data, error } = await admin
    .from("customer_verification_requests")
    .insert({
      request_key: `customer:${userId}:${Date.now()}:${crypto.randomUUID()}`,
      user_id: userId,
      reason_required: reason,
      source: "voluntary",
      requested_by: userId,
      requested_by_actor: "customer",
      is_voluntary: true,
      metadata_json: { consent_hint_shown: true }
    })
    .select("*")
    .single();
  if (error) throw error;

  await admin.from("customer_verification_events").insert({
    user_id: userId,
    request_id: data.id,
    event_type: "customer_verification_request_opened",
    actor_user_id: userId,
    actor_type: "customer",
    metadata_json: { reason_required: reason }
  }).throwOnError();

  return data;
}

async function downloadEvidence(admin: SupabaseAdmin, path: string, label: string) {
  const { data, error } = await admin.storage.from(BUCKET).download(path);
  if (error || !data) throw new Error(`${label}_download_failed`);
  const bytes = new Uint8Array(await data.arrayBuffer());
  assertImage(bytes, label);
  return bytes;
}

async function recordManualReviewFallback(admin: SupabaseAdmin, input: {
  userId: string;
  requestId: string | null;
  reason: string;
  errorCode: string;
  traceId: string;
  correlationId: string;
}) {
  const { data: check, error } = await admin.from("customer_identity_checks").insert({
    request_id: input.requestId,
    user_id: input.userId,
    check_type: "dni_selfie",
    provider: "aws_rekognition",
    status: "manual_review",
    document_status: "manual_review",
    selfie_status: "manual_review",
    face_match_status: "manual_review",
    manual_review_status: "pending",
    reason_required: input.reason,
    error_code: input.errorCode,
    error_message_safe: "La verificacion automatica no esta disponible. El equipo MIMIGO puede revisar la evidencia manualmente.",
    audit_metadata: {
      fallback: true,
      trace_id: input.traceId,
      correlation_id: input.correlationId
    }
  }).select("id").single();
  if (error) throw error;

  await admin.from("customer_trust_profiles").update({
    identity_verification_status: "manual_review",
    dni_verification_status: "manual_review",
    selfie_verification_status: "manual_review",
    manual_review_status: "pending",
    verification_required_reason: input.reason
  }).eq("user_id", input.userId).throwOnError();

  if (input.requestId) {
    await admin.from("customer_verification_requests").update({
      status: "manual_review",
      submitted_at: new Date().toISOString(),
      metadata_json: {
        fallback: true,
        error_code: input.errorCode,
        trace_id: input.traceId,
        correlation_id: input.correlationId
      }
    }).eq("id", input.requestId).throwOnError();
  }

  await admin.from("customer_verification_events").insert({
    user_id: input.userId,
    request_id: input.requestId,
    check_id: check.id,
    event_type: "customer_identity_auto_verification_fallback_manual_review",
    actor_user_id: input.userId,
    actor_type: "customer",
    metadata_json: {
      error_code: input.errorCode,
      trace_id: input.traceId,
      correlation_id: input.correlationId
    }
  }).throwOnError();

  await admin.from("customer_risk_signals").insert({
    user_id: input.userId,
    signal_key: `customer_identity:fallback:${input.userId}:${input.traceId}`,
    signal_type: "identity_verification_manual_review",
    severity: "medium",
    score_delta: 15,
    source: "customer_identity_verification",
    metadata_json: {
      error_code: input.errorCode,
      request_id: input.requestId,
      trace_id: input.traceId,
      correlation_id: input.correlationId
    }
  }).throwOnError();

  return check;
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);

  const traceId = crypto.randomUUID();
  const corrId = correlationId(req);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey) return fail("SERVER_NOT_CONFIGURED", 500);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const userResult = await requireUser(admin, req);
    if (!userResult.ok) return userResult.response;

    const body = await req.json().catch(() => ({}));
    const action = normalizeAction(body.action);
    const userId = userResult.user.id;

    if (action === "create_upload_intent") {
      if (body.consent_accepted !== true) return fail("CONSENT_REQUIRED", 400);
      const type = evidenceType(body.evidence_type);
      if (!type) return fail("INVALID_EVIDENCE_TYPE", 400);

      const request = await ensureOpenRequest(admin, userId, String(body.reason_required ?? "voluntary_trust_upgrade"));
      const mime = ["image/png", "image/webp", "image/jpeg"].includes(String(body.mime_type)) ? String(body.mime_type) : "image/jpeg";
      const path = `${userId}/${request.id}/${type}-${crypto.randomUUID()}.${extensionForMime(mime)}`;
      const { data, error } = await admin.storage.from(BUCKET).createSignedUploadUrl(path);
      if (error || !data?.signedUrl) throw error ?? new Error("signed_upload_unavailable");

      return json({
        ok: true,
        request_id: request.id,
        evidence_type: type,
        storage_bucket: BUCKET,
        storage_path: path,
        upload_url: data.signedUrl,
        token: data.token,
        trace_id: traceId,
        correlation_id: corrId
      });
    }

    if (action === "submit_evidence") {
      if (body.consent_accepted !== true) return fail("CONSENT_REQUIRED", 400);
      const type = evidenceType(body.evidence_type);
      if (!type) return fail("INVALID_EVIDENCE_TYPE", 400);
      const storagePath = String(body.storage_path ?? "").replace(/^\/+/, "");
      if (!storagePath.startsWith(`${userId}/`)) return fail("STORAGE_PATH_FORBIDDEN", 403);

      const request = await ensureOpenRequest(admin, userId, String(body.reason_required ?? "voluntary_trust_upgrade"));
      const clientMetadata =
        body.metadata_json && typeof body.metadata_json === "object" && !Array.isArray(body.metadata_json)
          ? body.metadata_json as Record<string, unknown>
          : {};
      const { data: evidence, error } = await admin.from("customer_identity_evidence").insert({
        request_id: request.id,
        user_id: userId,
        evidence_type: type,
        storage_bucket: BUCKET,
        storage_path: storagePath,
        mime_type: body.mime_type ? String(body.mime_type).slice(0, 80) : null,
        file_size_bytes: Number.isFinite(Number(body.file_size_bytes)) ? Number(body.file_size_bytes) : null,
        capture_width: Number.isFinite(Number(body.capture_width)) ? Number(body.capture_width) : null,
        capture_height: Number.isFinite(Number(body.capture_height)) ? Number(body.capture_height) : null,
        consent_accepted: true,
        retention_expires_at: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
        metadata_json: {
          ...clientMetadata,
          trace_id: traceId,
          correlation_id: corrId,
          device_capture: body.device_capture ?? null
        }
      }).select("id,evidence_type,review_status,created_at").single();
      if (error) throw error;

      await admin.from("customer_verification_requests").update({
        status: "submitted",
        submitted_at: new Date().toISOString()
      }).eq("id", request.id).throwOnError();

      await admin.from("customer_verification_events").insert({
        user_id: userId,
        request_id: request.id,
        event_type: `customer_identity_evidence_${type}_submitted`,
        actor_user_id: userId,
        actor_type: "customer",
        metadata_json: { evidence_id: evidence.id, trace_id: traceId, correlation_id: corrId }
      }).throwOnError();

      return json({ ok: true, request_id: request.id, evidence, trace_id: traceId, correlation_id: corrId });
    }

    if (action !== "process") {
      return fail("INVALID_ACTION", 400);
    }

    const { data: approvedCheck } = await admin
      .from("customer_identity_checks")
      .select("id,status,expires_at")
      .eq("user_id", userId)
      .eq("status", "approved")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (approvedCheck && (!approvedCheck.expires_at || new Date(approvedCheck.expires_at).getTime() > Date.now())) {
      return json({ ok: true, already_approved: true, check_id: approvedCheck.id });
    }

    const request = await ensureOpenRequest(admin, userId, String(body.reason_required ?? "voluntary_trust_upgrade"));
    if (Number(request.attempt_count ?? 0) >= Number(request.max_attempts ?? 3)) {
      return fail("VERIFICATION_ATTEMPTS_EXCEEDED", 429);
    }
    if (request.cooldown_until && new Date(request.cooldown_until).getTime() > Date.now()) {
      return fail("VERIFICATION_COOLDOWN_ACTIVE", 429);
    }

    const { data: evidenceRows, error: evidenceError } = await admin
      .from("customer_identity_evidence")
      .select("*")
      .eq("request_id", request.id)
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (evidenceError) throw evidenceError;

    const dniFront = evidenceRows?.find((row) => row.evidence_type === "dni_front");
    const selfie = evidenceRows?.find((row) => row.evidence_type === "selfie");
    if (!dniFront || !selfie) {
      return json({
        ok: true,
        status: "pending_evidence",
        missing: {
          dni_front: !dniFront,
          selfie: !selfie
        }
      }, 202);
    }

    const awsRegion = Deno.env.get("AWS_REGION") ?? "us-east-1";
    const awsAccessKeyId = Deno.env.get("AWS_ACCESS_KEY_ID");
    const awsSecretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");
    const hashSalt = Deno.env.get("CUSTOMER_IDENTITY_HASH_SALT") || Deno.env.get("MIMI_RISK_HASH_SALT") || Deno.env.get("PAYOUT_ACCOUNT_HASH_SALT") || "";
    if (!hashSalt) return fail("CUSTOMER_IDENTITY_HASH_SALT_MISSING", 500);

    if (!awsAccessKeyId || !awsSecretAccessKey) {
      const fallback = await recordManualReviewFallback(admin, {
        userId,
        requestId: request.id,
        reason: request.reason_required,
        errorCode: "aws_credentials_unavailable",
        traceId,
        correlationId: corrId
      });
      return json({ ok: true, status: "manual_review", provider_unavailable: true, check_id: fallback.id }, 202);
    }

    await admin.from("customer_verification_requests").update({
      status: "processing",
      attempt_count: Number(request.attempt_count ?? 0) + 1
    }).eq("id", request.id).throwOnError();

    try {
      const [dniBytes, selfieBytes] = await Promise.all([
        downloadEvidence(admin, dniFront.storage_path, "dni_front"),
        downloadEvidence(admin, selfie.storage_path, "selfie")
      ]);

      const rekognition = new RekognitionClient({
        region: awsRegion,
        credentials: {
          accessKeyId: awsAccessKeyId,
          secretAccessKey: awsSecretAccessKey
        }
      });

      const [faceResult, textResult, compareResult] = await Promise.all([
        withTimeout(rekognition.send(new DetectFacesCommand({
          Image: { Bytes: selfieBytes },
          Attributes: ["DEFAULT"]
        })), REKOGNITION_TIMEOUT_MS, "detect_faces"),
        withTimeout(rekognition.send(new DetectTextCommand({
          Image: { Bytes: dniBytes }
        })), REKOGNITION_TIMEOUT_MS, "detect_text"),
        withTimeout(rekognition.send(new CompareFacesCommand({
          SourceImage: { Bytes: dniBytes },
          TargetImage: { Bytes: selfieBytes },
          SimilarityThreshold: 65
        })), REKOGNITION_TIMEOUT_MS, "compare_faces")
      ]);

      const ocrLines = (textResult.TextDetections ?? [])
        .filter((item) => item.Type === "LINE")
        .map((item) => item.DetectedText ?? "")
        .filter(Boolean);
      const parsed = parseDniOcr(ocrLines.join("\n"));
      const documentHash = parsed.documentNumber ? await sha256Hex(`${parsed.documentNumber}:${hashSalt}`) : null;
      const faceDetected = (faceResult.FaceDetails?.length ?? 0) > 0;
      const faceMatch = Number(compareResult.FaceMatches?.[0]?.Similarity ?? 0);
      const flags: string[] = [];
      if (!faceDetected) flags.push("selfie_no_face");
      if (!parsed.documentNumber) flags.push("dni_number_not_detected");
      if (faceMatch < 65) flags.push("face_match_low");

      const score = clamp(
        (faceDetected ? 20 : 0) +
        (parsed.documentNumber ? 20 : 0) +
        faceMatch * 0.6 -
        flags.length * 12
      );
      const status = score >= 82 && faceDetected && parsed.documentNumber && faceMatch >= 75
        ? "approved"
        : score >= 55
          ? "manual_review"
          : "rejected";

      const { data: check, error: checkError } = await admin.from("customer_identity_checks").insert({
        request_id: request.id,
        user_id: userId,
        check_type: "dni_selfie",
        provider: "aws_rekognition",
        status,
        risk_score: Math.max(0, 100 - score),
        ai_score: score,
        confidence: faceMatch ? Number((faceMatch / 100).toFixed(4)) : null,
        document_status: parsed.documentNumber ? "approved" : "manual_review",
        selfie_status: faceDetected ? "approved" : "rejected",
        face_match_status: faceMatch >= 75 ? "matched" : faceMatch >= 55 ? "manual_review" : "mismatch",
        liveness_status: "not_required",
        manual_review_status: status === "manual_review" ? "pending" : status,
        reason_required: request.reason_required,
        requested_by: request.requested_by ?? userId,
        completed_at: new Date().toISOString(),
        expires_at: status === "approved" ? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString() : null,
        evidence_document_id: dniFront.id,
        evidence_selfie_id: selfie.id,
        evidence_storage_path: `${BUCKET}/${userId}/${request.id}`,
        masked_document_reference: maskedDocument(parsed.documentNumber),
        document_number_hash: documentHash,
        document_number_last4: parsed.documentNumber?.slice(-4) ?? null,
        audit_metadata: {
          flags,
          face_detected: faceDetected,
          face_match_score: faceMatch,
          name_hint_detected: Boolean(parsed.nameHint),
          trace_id: traceId,
          correlation_id: corrId
        }
      }).select("*").single();
      if (checkError) throw checkError;

      await admin.from("customer_verification_requests").update({
        status: status === "approved" ? "approved" : status === "rejected" ? "rejected" : "manual_review",
        completed_at: status === "approved" || status === "rejected" ? new Date().toISOString() : null
      }).eq("id", request.id).throwOnError();

      await admin.from("customer_trust_profiles").update({
        identity_verification_status: status,
        dni_verification_status: parsed.documentNumber ? "approved" : "manual_review",
        selfie_verification_status: faceDetected ? "approved" : "rejected",
        manual_review_status: status === "manual_review" ? "pending" : status === "approved" ? "approved" : "rejected",
        trust_level: status === "approved" ? "level_3" : status === "rejected" ? "restricted" : "level_2",
        risk_score: Math.max(0, 100 - score),
        risk_flags: flags,
        verification_required_reason: request.reason_required
      }).eq("user_id", userId).throwOnError();

      await admin.from("customer_verification_events").insert({
        user_id: userId,
        request_id: request.id,
        check_id: check.id,
        event_type: `customer_identity_${status}`,
        actor_user_id: userId,
        actor_type: "customer",
        metadata_json: {
          ai_score: score,
          face_match_status: check.face_match_status,
          document_detected: Boolean(parsed.documentNumber),
          trace_id: traceId,
          correlation_id: corrId
        }
      }).throwOnError();

      await admin.from("customer_risk_signals").insert({
        user_id: userId,
        signal_key: `customer_identity:${status}:${userId}:${traceId}`,
        signal_type: `identity_verification_${status}`,
        severity: status === "rejected" ? "high" : status === "manual_review" ? "medium" : "low",
        score_delta: status === "rejected" ? 35 : status === "manual_review" ? 12 : -10,
        source: "customer_identity_verification",
        metadata_json: {
          request_id: request.id,
          check_id: check.id,
          face_match_status: check.face_match_status,
          flags,
          trace_id: traceId,
          correlation_id: corrId
        }
      }).throwOnError();

      return json({
        ok: true,
        status,
        check_id: check.id,
        ai_score: score,
        confidence: check.confidence,
        manual_review_required: status === "manual_review",
        trace_id: traceId,
        correlation_id: corrId
      });
    } catch (awsError) {
      const errorCode = safeErrorCode(awsError);
      const fallback = await recordManualReviewFallback(admin, {
        userId,
        requestId: request.id,
        reason: request.reason_required,
        errorCode,
        traceId,
        correlationId: corrId
      });
      return json({ ok: true, status: "manual_review", provider_unavailable: true, error_code: errorCode, check_id: fallback.id }, 202);
    }
  } catch (error) {
    console.error("[customer-identity-verification]", error instanceof Error ? error.message : String(error));
    return fail("CUSTOMER_IDENTITY_VERIFICATION_FAILED", 500, { trace_id: traceId, correlation_id: corrId });
  }
});
