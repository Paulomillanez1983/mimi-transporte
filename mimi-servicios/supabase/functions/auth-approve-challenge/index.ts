import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  auditPhoneEvent,
  corsHeaders,
  getCorrelationId,
  json,
  requiredEnv,
  requireUser,
  phoneLog,
} from "../_shared/client-phone.ts";
import { cleanText, markDeviceTrusted, normalizeRole } from "../_shared/auth-device.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = requiredEnv();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const challengeId = cleanText(body.challenge_id || body.challengeId, 80);
    const action = String(body.action || "").toLowerCase();
    const deviceId = cleanText(body.device_id || body.deviceId, 180) || null;
    const requestedRole = body.role || body.actor_role ? normalizeRole(body.role || body.actor_role) : null;

    if (!challengeId) return json({ ok: false, code: "challenge_id_required", error: "challenge_id_required", correlation_id: correlationId }, 400);
    if (action !== "approve" && action !== "reject") return json({ ok: false, code: "challenge_action_invalid", error: "challenge_action_invalid", correlation_id: correlationId }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const { data: challenge, error: challengeError } = await admin
      .from("auth_verification_challenges")
      .select("*")
      .eq("id", challengeId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (challengeError) throw challengeError;
    if (!challenge) return json({ ok: false, code: "challenge_not_found", error: "challenge_not_found", correlation_id: correlationId }, 404);
    if (requestedRole && requestedRole !== challenge.actor_role) {
      return json({ ok: false, code: "challenge_role_mismatch", error: "challenge_role_mismatch", correlation_id: correlationId }, 403);
    }

    const now = new Date();
    if (challenge.status !== "pending") {
      return json({ ok: true, status: challenge.status, challenge_id: challenge.id, correlation_id: correlationId });
    }
    if (Date.parse(challenge.expires_at) <= now.getTime()) {
      await admin.from("auth_verification_challenges").update({ status: "expired" }).eq("id", challenge.id);
      return json({ ok: true, status: "expired", challenge_id: challenge.id, correlation_id: correlationId });
    }

    const nextStatus = action === "approve" ? "approved" : "rejected";
    await admin
      .from("auth_verification_challenges")
      .update({
        status: nextStatus,
        attempts: Number(challenge.attempts || 0) + 1,
        approved_at: action === "approve" ? now.toISOString() : null,
        rejected_at: action === "reject" ? now.toISOString() : null,
        approved_by_device_id: action === "approve" ? deviceId : null,
        rejected_by_device_id: action === "reject" ? deviceId : null,
      })
      .eq("id", challenge.id);

    if (action === "approve" && deviceId) {
      await markDeviceTrusted(admin, user.id, challenge.actor_role, deviceId, `${challenge.channel}_challenge_approved`);
    }

    await auditPhoneEvent(admin, {
      userId: user.id,
      eventType: action === "approve" ? "auth_push_challenge_approved" : "auth_push_challenge_rejected",
      entityId: challenge.id,
      req,
      metadata: {
        actor_role: challenge.actor_role,
        purpose: challenge.purpose,
        channel: challenge.channel,
        status: nextStatus,
        device_id: deviceId,
      },
    });

    phoneLog("auth_challenge_resolved", {
      correlation_id: correlationId,
      user_id: user.id,
      challenge_id: challenge.id,
      status: nextStatus,
    });

    return json({ ok: true, status: nextStatus, challenge_id: challenge.id, correlation_id: correlationId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    phoneLog("auth_approve_challenge_failed", { correlation_id: correlationId, error: message });
    return json({ ok: false, code: message, error: message, correlation_id: correlationId }, message === "AUTH_REQUIRED" ? 401 : 400);
  }
});
