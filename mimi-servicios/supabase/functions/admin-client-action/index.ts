import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id, x-request-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const ACTIONS = new Set([
  "suspend",
  "limit",
  "temporary_block",
  "mark_fraud",
  "reset_trust",
  "request_verification",
  "approve_verification",
  "reject_verification",
  "unlock",
  "add_note",
  "expire_verification"
]);

const WRITE_ROLES = new Set(["SUPERADMIN", "SUPER_ADMIN", "ADMIN", "TRUST_ADMIN", "SAFETY_ADMIN", "SUPPORT_ADMIN"]);
const NOTE_ROLES = new Set(["SUPERADMIN", "SUPER_ADMIN", "ADMIN", "TRUST_ADMIN", "SAFETY_ADMIN", "SUPPORT_ADMIN", "TRUST_ANALYST"]);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function fail(error: string, status = 400, details: unknown = null) {
  return json({ ok: false, error, details }, status);
}

function corr(req: Request) {
  return req.headers.get("x-correlation-id") || req.headers.get("x-request-id") || crypto.randomUUID();
}

function normalizeAction(value: unknown) {
  const action = String(value ?? "").trim().toLowerCase();
  return ACTIONS.has(action) ? action : "";
}

function maskPhone(phone: unknown) {
  const digits = String(phone ?? "").replace(/\D/g, "");
  if (!digits) return null;
  return `***${digits.slice(-4)}`;
}

async function requireAdmin(supabase: ReturnType<typeof createClient>, req: Request, action: string) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false as const, response: fail("AUTH_REQUIRED", 401) };

  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData?.user?.id) return { ok: false as const, response: fail("AUTH_INVALID", 401) };

  const { data: adminUser, error: adminError } = await supabase
    .from("admin_users")
    .select("user_id,role,active")
    .eq("user_id", userData.user.id)
    .eq("active", true)
    .maybeSingle();

  const role = String(adminUser?.role ?? "").toUpperCase();
  const allowed = action === "add_note" ? NOTE_ROLES : WRITE_ROLES;
  if (adminError || !adminUser || !allowed.has(role)) {
    return { ok: false as const, response: fail("FORBIDDEN", 403) };
  }

  return { ok: true as const, user: userData.user, role };
}

async function ensureCustomerProfile(supabase: ReturnType<typeof createClient>, userId: string) {
  const { data: existing, error: existingError } = await supabase
    .from("customer_trust_profiles")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) return existing as Record<string, unknown>;

  const { data: authUser } = await supabase.auth.admin.getUserById(userId);
  const { data: clientProfile } = await supabase
    .from("svc_client_profiles")
    .select("full_name,email,avatar_url,phone_number,phone_verified,phone_verified_at,created_at")
    .eq("user_id", userId)
    .maybeSingle();

  const payload = {
    user_id: userId,
    full_name: clientProfile?.full_name ?? authUser?.user?.user_metadata?.full_name ?? authUser?.user?.user_metadata?.name ?? null,
    email: clientProfile?.email ?? authUser?.user?.email ?? null,
    avatar_url: clientProfile?.avatar_url ?? authUser?.user?.user_metadata?.avatar_url ?? authUser?.user?.user_metadata?.picture ?? null,
    phone_masked: maskPhone(clientProfile?.phone_number),
    phone_verified: clientProfile?.phone_verified === true,
    phone_verified_at: clientProfile?.phone_verified_at ?? null,
    trust_level: clientProfile?.phone_verified === true ? "level_1" : "level_0",
    metadata_json: { source: "admin-client-action:ensure" }
  };

  const { data, error } = await supabase
    .from("customer_trust_profiles")
    .insert(payload)
    .select("*")
    .single();
  if (error) throw error;
  return data as Record<string, unknown>;
}

function nextProfilePatch(action: string, current: Record<string, unknown>, reason: string, expiresAt: string | null) {
  const flags = new Set<string>(Array.isArray(current.risk_flags) ? current.risk_flags.map(String) : []);
  const fraudFlags = new Set<string>(Array.isArray(current.fraud_flags) ? current.fraud_flags.map(String) : []);
  const patch: Record<string, unknown> = {
    metadata_json: {
      ...(typeof current.metadata_json === "object" && current.metadata_json ? current.metadata_json as Record<string, unknown> : {}),
      last_admin_reason: reason,
      last_admin_action: action
    }
  };

  if (action === "suspend") patch.account_status = "suspended";
  if (action === "limit") patch.account_status = "limited";
  if (action === "temporary_block") {
    patch.account_status = "temporarily_blocked";
    patch.metadata_json = { ...(patch.metadata_json as Record<string, unknown>), temporary_block_until: expiresAt };
  }
  if (action === "mark_fraud") {
    patch.account_status = "manual_review";
    patch.risk_score = Math.max(Number(current.risk_score ?? 0), 90);
    patch.manual_review_status = "pending";
    flags.add("admin_marked_fraud");
    fraudFlags.add("admin_marked_fraud");
  }
  if (action === "reset_trust") {
    patch.account_status = "active";
    patch.trust_level = current.phone_verified === true ? "level_1" : "level_0";
    patch.risk_score = 0;
    patch.manual_review_status = "none";
    patch.risk_flags = [];
    patch.fraud_flags = [];
  }
  if (action === "request_verification") {
    patch.identity_verification_status = "requested";
    patch.manual_review_status = "pending";
    patch.verification_required_reason = reason;
    patch.verification_requested_at = new Date().toISOString();
    patch.verification_expires_at = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000).toISOString();
  }
  if (action === "approve_verification") {
    patch.account_status = "active";
    patch.trust_level = "level_3";
    patch.identity_verification_status = "approved";
    patch.dni_verification_status = "approved";
    patch.selfie_verification_status = "approved";
    patch.manual_review_status = "approved";
    patch.verification_required_reason = null;
  }
  if (action === "reject_verification") {
    patch.identity_verification_status = "rejected";
    patch.dni_verification_status = "rejected";
    patch.selfie_verification_status = "rejected";
    patch.manual_review_status = "rejected";
    flags.add("identity_rejected");
  }
  if (action === "unlock") {
    patch.account_status = "active";
    patch.manual_review_status = "none";
  }
  if (action === "expire_verification") {
    patch.identity_verification_status = "expired";
    patch.dni_verification_status = "not_required";
    patch.selfie_verification_status = "not_required";
    patch.liveness_status = "not_required";
    patch.manual_review_status = "none";
  }

  if (flags.size && patch.risk_flags === undefined) patch.risk_flags = Array.from(flags);
  if (fraudFlags.size && patch.fraud_flags === undefined) patch.fraud_flags = Array.from(fraudFlags);
  return patch;
}

async function audit(supabase: ReturnType<typeof createClient>, input: {
  targetUserId: string;
  actorUserId: string;
  action: string;
  reason: string;
  traceId: string;
  req: Request;
  metadata?: Record<string, unknown>;
}) {
  await supabase.from("audit_logs").insert({
    user_id: input.targetUserId,
    actor_type: "admin",
    event_type: `admin.customer.${input.action}`,
    entity_type: "customer_trust_profile",
    entity_id: input.targetUserId,
    metadata: {
      reason: input.reason,
      actor_user_id: input.actorUserId,
      trace_id: input.traceId,
      ...(input.metadata ?? {})
    },
    user_agent: input.req.headers.get("user-agent")?.slice(0, 300) ?? null
  }).throwOnError().catch((error) => {
    console.warn("[admin-client-action.audit]", error?.message || error);
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return fail("METHOD_NOT_ALLOWED", 405);

  const traceId = crypto.randomUUID();
  const correlationId = corr(req);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey) return fail("SERVER_NOT_CONFIGURED", 500);

    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const body = await req.json().catch(() => ({}));
    const action = normalizeAction(body.action);
    if (!action) return fail("INVALID_ACTION", 400);

    const admin = await requireAdmin(supabase, req, action);
    if (!admin.ok) return admin.response;

    const userId = String(body.user_id ?? body.userId ?? "").trim();
    const reason = String(body.reason ?? body.notes ?? "").trim().slice(0, 700);
    const note = String(body.note ?? body.notes ?? reason ?? "").trim().slice(0, 1000);
    const expiresAt = body.expires_at ? String(body.expires_at) : null;

    if (!userId) return fail("USER_ID_REQUIRED", 400);
    if (action !== "reset_trust" && action !== "unlock" && action !== "add_note" && !reason) {
      return fail("REASON_REQUIRED", 400);
    }
    if (action === "add_note" && !note) return fail("NOTE_REQUIRED", 400);

    const current = await ensureCustomerProfile(supabase, userId);
    let updated = current;

    if (action !== "add_note") {
      const patch = nextProfilePatch(action, current, reason, expiresAt);
      const { data, error } = await supabase
        .from("customer_trust_profiles")
        .update(patch)
        .eq("user_id", userId)
        .select("*")
        .single();
      if (error) throw error;
      updated = data;
    }

    if (action === "add_note") {
      await supabase.from("customer_admin_notes").insert({
        user_id: userId,
        note,
        severity: String(body.severity ?? "info").toLowerCase(),
        created_by: admin.user.id,
        metadata_json: { trace_id: traceId, correlation_id: correlationId }
      }).throwOnError();
    }

    if (action === "request_verification") {
      const requestKey = `admin:${userId}:${Date.now()}:${crypto.randomUUID()}`;
      await supabase.from("customer_verification_requests").insert({
        request_key: requestKey,
        user_id: userId,
        reason_required: reason,
        source: "admin",
        priority: String(body.priority ?? "normal").toLowerCase(),
        requested_by: admin.user.id,
        requested_by_actor: "admin",
        metadata_json: { trace_id: traceId, correlation_id: correlationId }
      }).throwOnError();
    }

    if (["approve_verification", "reject_verification", "expire_verification"].includes(action)) {
      const requestStatus = action === "approve_verification" ? "approved" : action === "reject_verification" ? "rejected" : "expired";
      await supabase
        .from("customer_verification_requests")
        .update({ status: requestStatus, completed_at: new Date().toISOString(), metadata_json: { admin_action: action, reason, trace_id: traceId } })
        .eq("user_id", userId)
        .in("status", ["requested", "submitted", "processing", "manual_review"])
        .throwOnError();
    }

    await supabase.from("customer_account_actions").insert({
      user_id: userId,
      action_type: action,
      status: "applied",
      reason: reason || note || action,
      previous_account_status: String(current.account_status ?? ""),
      next_account_status: String(updated.account_status ?? current.account_status ?? ""),
      previous_trust_level: String(current.trust_level ?? ""),
      next_trust_level: String(updated.trust_level ?? current.trust_level ?? ""),
      expires_at: expiresAt,
      created_by: admin.user.id,
      trace_id: traceId,
      metadata_json: { correlation_id: correlationId, role: admin.role }
    }).throwOnError();

    await supabase.from("customer_verification_events").insert({
      user_id: userId,
      event_type: `admin_${action}`,
      actor_user_id: admin.user.id,
      actor_type: "admin",
      metadata_json: {
        reason: reason || note || action,
        trace_id: traceId,
        correlation_id: correlationId,
        account_status: updated.account_status,
        trust_level: updated.trust_level
      }
    }).throwOnError();

    if (["mark_fraud", "request_verification", "reject_verification"].includes(action)) {
      await supabase.from("customer_risk_signals").insert({
        user_id: userId,
        signal_key: `admin:${action}:${userId}:${traceId}`,
        signal_type: action,
        severity: action === "mark_fraud" ? "critical" : "high",
        score_delta: action === "mark_fraud" ? 90 : 20,
        source: "admin",
        metadata_json: { reason, trace_id: traceId, correlation_id: correlationId }
      }).throwOnError();
    }

    await audit(supabase, {
      targetUserId: userId,
      actorUserId: admin.user.id,
      action,
      reason: reason || note || action,
      traceId,
      req,
      metadata: { correlation_id: correlationId, role: admin.role }
    });

    return json({ ok: true, profile: updated, trace_id: traceId, correlation_id: correlationId });
  } catch (error) {
    console.error("[admin-client-action]", error instanceof Error ? error.message : String(error));
    return fail("ADMIN_CLIENT_ACTION_FAILED", 500, { trace_id: traceId, correlation_id: correlationId });
  }
});
