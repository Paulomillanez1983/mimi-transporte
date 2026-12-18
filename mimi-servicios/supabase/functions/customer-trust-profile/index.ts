import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("MIMI_CORS_ALLOW_ORIGIN") || "https://mimigo.com.ar",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id, x-request-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

type SupabaseAdmin = any;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function fail(error: string, status = 400, details: unknown = null) {
  return json({ ok: false, error, details }, status);
}

function maskPhone(phone: unknown) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (!digits) return null;
  return `***${digits.slice(-4)}`;
}

function safeProfile(profile: Record<string, unknown> | null) {
  if (!profile) return null;
  return {
    user_id: profile.user_id,
    full_name: profile.full_name,
    email: profile.email,
    avatar_url: profile.avatar_url,
    phone_masked: profile.phone_masked,
    phone_verified: profile.phone_verified,
    phone_verified_at: profile.phone_verified_at,
    account_status: profile.account_status,
    trust_level: profile.trust_level,
    risk_score: profile.risk_score,
    reputation_score: profile.reputation_score,
    device_consistency_score: profile.device_consistency_score,
    identity_verification_status: profile.identity_verification_status,
    dni_verification_status: profile.dni_verification_status,
    selfie_verification_status: profile.selfie_verification_status,
    liveness_status: profile.liveness_status,
    manual_review_status: profile.manual_review_status,
    verification_required_reason: profile.verification_required_reason,
    verification_requested_at: profile.verification_requested_at,
    verification_expires_at: profile.verification_expires_at,
    latest_activity_at: profile.latest_activity_at,
    latest_risk_at: profile.latest_risk_at,
    created_at: profile.created_at,
    updated_at: profile.updated_at
  };
}

async function requireUser(admin: SupabaseAdmin, req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false as const, response: fail("AUTH_REQUIRED", 401) };
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user?.id) return { ok: false as const, response: fail("AUTH_INVALID", 401) };
  return { ok: true as const, user: data.user };
}

async function ensureCustomerProfile(admin: SupabaseAdmin, user: { id: string; email?: string | null; user_metadata?: Record<string, unknown> }) {
  const { data: current, error: currentError } = await admin
    .from("customer_trust_profiles")
    .select("*")
    .eq("user_id", user.id)
    .maybeSingle();
  if (currentError) throw currentError;
  if (current) return current as Record<string, unknown>;

  const { data: clientProfile } = await admin
    .from("svc_client_profiles")
    .select("full_name,email,avatar_url,phone_number,phone_verified,phone_verified_at")
    .eq("user_id", user.id)
    .maybeSingle();

  const payload = {
    user_id: user.id,
    full_name: clientProfile?.full_name ?? user.user_metadata?.full_name ?? user.user_metadata?.name ?? null,
    email: clientProfile?.email ?? user.email ?? null,
    avatar_url: clientProfile?.avatar_url ?? user.user_metadata?.avatar_url ?? user.user_metadata?.picture ?? null,
    phone_masked: maskPhone(clientProfile?.phone_number),
    phone_verified: clientProfile?.phone_verified === true,
    phone_verified_at: clientProfile?.phone_verified_at ?? null,
    trust_level: clientProfile?.phone_verified === true ? "level_1" : "level_0",
    metadata_json: { source: "customer-trust-profile:ensure" }
  };

  const { data, error } = await admin
    .from("customer_trust_profiles")
    .insert(payload)
    .select("*")
    .single();
  if (error) throw error;
  return data as Record<string, unknown>;
}

async function openVerificationRequest(admin: SupabaseAdmin, userId: string, body: Record<string, unknown>, actor: "customer" | "system" = "customer") {
  const now = new Date();
  const openStatuses = ["requested", "submitted", "processing", "manual_review", "cooldown"];

  const { data: approvedRows } = await admin
    .from("customer_identity_checks")
    .select("id,expires_at,status,created_at")
    .eq("user_id", userId)
    .eq("status", "approved")
    .order("created_at", { ascending: false })
    .limit(3);

  const approved = (approvedRows ?? []).find((row: Record<string, unknown>) => !row.expires_at || new Date(String(row.expires_at)).getTime() > now.getTime());
  if (approved) {
    return { ok: true, already_approved: true, request: null };
  }

  const { data: existing } = await admin
    .from("customer_verification_requests")
    .select("*")
    .eq("user_id", userId)
    .in("status", openStatuses)
    .gt("expires_at", now.toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) return { ok: true, existing: true, request: existing };

  const reason = String(body.reason_required ?? body.reason ?? "voluntary_trust_upgrade").trim().slice(0, 180);
  const requestKey = `${actor}:${userId}:${reason}:${crypto.randomUUID()}`;
  const { data, error } = await admin
    .from("customer_verification_requests")
    .insert({
      request_key: requestKey,
      user_id: userId,
      reason_required: reason,
      source: actor === "customer" ? "voluntary" : "risk_engine",
      priority: String(body.priority ?? "normal").toLowerCase(),
      requested_by: actor === "customer" ? userId : null,
      requested_by_actor: actor,
      is_voluntary: actor === "customer",
      metadata_json: {
        consent_hint_shown: true,
        requested_from: body.source ?? "client_trust_center"
      }
    })
    .select("*")
    .single();
  if (error) throw error;

  await admin
    .from("customer_trust_profiles")
    .update({
      identity_verification_status: "requested",
      manual_review_status: "pending",
      verification_required_reason: reason,
      verification_requested_at: new Date().toISOString(),
      verification_expires_at: data.expires_at
    })
    .eq("user_id", userId)
    .throwOnError();

  await admin.from("customer_verification_events").insert({
    user_id: userId,
    request_id: data.id,
    event_type: actor === "customer" ? "customer_verification_requested_voluntarily" : "customer_verification_requested_by_risk",
    actor_user_id: actor === "customer" ? userId : null,
    actor_type: actor,
    metadata_json: { reason_required: reason }
  }).throwOnError();

  return { ok: true, request: data };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey) return fail("SERVER_NOT_CONFIGURED", 500);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const userResult = await requireUser(admin, req);
    if (!userResult.ok) return userResult.response;

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "get_status").trim().toLowerCase();
    const profile = await ensureCustomerProfile(admin, userResult.user);

    if (action === "request_verification") {
      await openVerificationRequest(admin, userResult.user.id, body, "customer");
    } else if (action !== "get_status") {
      return fail("INVALID_ACTION", 400);
    }

    const [
      refreshed,
      requests,
      checks,
      events,
      risks
    ] = await Promise.all([
      admin.from("customer_trust_profiles").select("*").eq("user_id", userResult.user.id).maybeSingle(),
      admin.from("customer_verification_requests").select("id,status,reason_required,source,priority,requested_at,submitted_at,completed_at,expires_at,attempt_count,max_attempts,cooldown_until").eq("user_id", userResult.user.id).order("created_at", { ascending: false }).limit(8),
      admin.from("customer_identity_checks").select("id,request_id,status,provider,check_type,risk_score,ai_score,confidence,document_status,selfie_status,face_match_status,liveness_status,manual_review_status,reason_required,error_code,error_message_safe,created_at,completed_at,expires_at").eq("user_id", userResult.user.id).order("created_at", { ascending: false }).limit(8),
      admin.from("customer_verification_events").select("id,event_type,actor_type,metadata_json,created_at").eq("user_id", userResult.user.id).order("created_at", { ascending: false }).limit(20),
      admin.from("customer_risk_signals").select("id,signal_type,severity,score_delta,source,metadata_json,created_at").eq("user_id", userResult.user.id).order("created_at", { ascending: false }).limit(20)
    ]);

    if (refreshed.error) throw refreshed.error;

    return json({
      ok: true,
      profile: safeProfile(refreshed.data ?? profile),
      verification_requests: requests.data ?? [],
      identity_checks: checks.data ?? [],
      verification_events: events.data ?? [],
      risk_signals: risks.data ?? [],
      privacy: {
        documents_shared_with_providers: false,
        sensitive_values_masked: true,
        aws_runs_only_after_evidence_upload: true
      }
    });
  } catch (error) {
    console.error("[customer-trust-profile]", error instanceof Error ? error.message : String(error));
    return fail("CUSTOMER_TRUST_PROFILE_FAILED", 500);
  }
});
