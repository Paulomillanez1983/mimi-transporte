import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

const PROFILE_COLUMNS = [
  "id",
  "user_id",
  "full_name",
  "email",
  "avatar_url",
  "phone_masked",
  "phone_verified",
  "phone_verified_at",
  "account_status",
  "trust_level",
  "risk_score",
  "reputation_score",
  "device_consistency_score",
  "identity_verification_status",
  "dni_verification_status",
  "selfie_verification_status",
  "liveness_status",
  "manual_review_status",
  "service_requests_count",
  "completed_services_count",
  "cancellations_count",
  "successful_payments_count",
  "refunds_count",
  "chargebacks_count",
  "disputes_count",
  "reports_count",
  "fraud_flags",
  "risk_flags",
  "verification_required_reason",
  "verification_requested_at",
  "latest_activity_at",
  "latest_risk_at",
  "last_login_at",
  "last_seen_at",
  "created_at",
  "updated_at"
].join(",");

const REQUEST_COLUMNS = "id,client_user_id,status,total_price_snapshot,currency,created_at,updated_at,completed_at,cancelled_at,cancelled_by,cancellation_reason";
const REVIEW_COLUMNS = "id,request_id,client_user_id,provider_id,rating,stars,created_at";
const DEVICE_COLUMNS = "id,user_id,device_id,platform,active,last_seen_at,created_at,updated_at";
const RISK_COLUMNS = "id,actor_user_id,subject_type,subject_key,current_score,risk_level,recommendation,factors,updated_at,last_event_id";
const FRAUD_COLUMNS = "id,event_type,actor_user_id,visitor_id_hash,risk_score,risk_level,recommendation,reasons,metadata,created_at";
const VERIFICATION_REQUEST_COLUMNS = "id,user_id,status,reason_required,source,priority,requested_at,submitted_at,completed_at,expires_at,attempt_count";
const IDENTITY_CHECK_COLUMNS = "id,user_id,request_id,status,provider,check_type,risk_score,ai_score,confidence,document_status,selfie_status,face_match_status,liveness_status,manual_review_status,reason_required,error_code,error_message_safe,created_at,updated_at,completed_at";
const NOTE_COLUMNS = "id,user_id,note,severity,created_by,created_at";
const ACTION_COLUMNS = "id,user_id,action_type,status,reason,next_account_status,next_trust_level,created_by,created_at,expires_at";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function clampInt(value: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function normalizeFilter(value: unknown) {
  const raw = String(value ?? "all").trim().toLowerCase();
  if (["active", "limited", "blocked", "suspended", "verification", "high_risk", "manual_review"].includes(raw)) return raw;
  return "all";
}

function escapeLike(value: string) {
  return value.replaceAll("%", "\\%").replaceAll("_", "\\_").replaceAll(",", "\\,");
}

function riskFlagsFromRows(client: Record<string, unknown>, fraudRows: Record<string, unknown>[] = [], riskRow: Record<string, unknown> | null = null) {
  const direct = Array.isArray(client.risk_flags) ? client.risk_flags.map(String) : [];
  const fraud = fraudRows
    .filter((row) => ["high", "critical"].includes(String(row.risk_level || "").toLowerCase()))
    .flatMap((row) => Array.isArray(row.reasons) ? row.reasons.map(String) : [String(row.event_type || "risk_event")]);
  const risk = riskRow?.risk_level && ["high", "critical"].includes(String(riskRow.risk_level).toLowerCase())
    ? [`risk_score:${riskRow.risk_level}`]
    : [];
  return Array.from(new Set([...direct, ...fraud, ...risk])).slice(0, 12);
}

function groupBy<T extends Record<string, unknown>>(rows: T[], key: string) {
  const grouped = new Map<string, T[]>();
  rows.forEach((row) => {
    const value = String(row[key] ?? "");
    if (!value) return;
    if (!grouped.has(value)) grouped.set(value, []);
    grouped.get(value)?.push(row);
  });
  return grouped;
}

async function requireAdmin(supabase: ReturnType<typeof createClient>, req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!token) return { ok: false as const, response: json({ ok: false, error: "AUTH_REQUIRED" }, 401) };

  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  if (userError || !userData?.user?.id) {
    return { ok: false as const, response: json({ ok: false, error: "AUTH_INVALID" }, 401) };
  }

  const { data: adminUser, error: adminError } = await supabase
    .from("admin_users")
    .select("user_id,role,active")
    .eq("user_id", userData.user.id)
    .eq("active", true)
    .maybeSingle();

  const role = String(adminUser?.role ?? "").toUpperCase();
  const allowed = new Set(["SUPERADMIN", "SUPER_ADMIN", "ADMIN", "SUPPORT_ADMIN", "TRUST_ADMIN", "SAFETY_ADMIN", "TRUST_ANALYST", "AUDITOR"]);
  if (adminError || !adminUser || !allowed.has(role)) {
    return { ok: false as const, response: json({ ok: false, error: "FORBIDDEN" }, 403) };
  }

  return { ok: true as const, user: userData.user, role };
}

async function optionalQuery<T>(query: PromiseLike<{ data: T[] | null; error: unknown }>) {
  try {
    const { data, error } = await query;
    if (error) return [];
    return data ?? [];
  } catch {
    return [];
  }
}

async function loadStats(supabase: ReturnType<typeof createClient>) {
  const [
    total,
    active,
    limited,
    blocked,
    highRisk,
    verification,
    identityApproved
  ] = await Promise.all([
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).eq("account_status", "active"),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).eq("account_status", "limited"),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).in("account_status", ["temporarily_blocked", "suspended", "blocked"]),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).gte("risk_score", 55),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).in("identity_verification_status", ["requested", "pending", "processing", "manual_review"]),
    supabase.from("customer_trust_profiles").select("id", { count: "exact", head: true }).eq("identity_verification_status", "approved")
  ]);

  return {
    total: total.count ?? 0,
    active: active.count ?? 0,
    limited: limited.count ?? 0,
    blocked: blocked.count ?? 0,
    high_risk: highRisk.count ?? 0,
    verification: verification.count ?? 0,
    identity_approved: identityApproved.count ?? 0
  };
}

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey) return json({ ok: false, error: "SERVER_NOT_CONFIGURED" }, 500);

    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const admin = await requireAdmin(supabase, req);
    if (!admin.ok) return admin.response;

    const body = await req.json().catch(() => ({}));
    const page = clampInt(body.page, 1, 1, 10000);
    const pageSize = clampInt(body.pageSize ?? body.page_size, 30, 10, 100);
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;
    const status = normalizeFilter(body.status ?? body.filter);
    const queryText = String(body.query ?? "").trim().slice(0, 120);

    let profileQuery = supabase
      .from("customer_trust_profiles")
      .select(PROFILE_COLUMNS, { count: "exact" })
      .order(status === "high_risk" ? "risk_score" : "updated_at", { ascending: false })
      .range(from, to);

    if (status === "active") profileQuery = profileQuery.eq("account_status", "active");
    if (status === "limited") profileQuery = profileQuery.eq("account_status", "limited");
    if (status === "blocked") profileQuery = profileQuery.in("account_status", ["temporarily_blocked", "suspended", "blocked"]);
    if (status === "high_risk") profileQuery = profileQuery.gte("risk_score", 55);
    if (status === "verification") profileQuery = profileQuery.in("identity_verification_status", ["requested", "pending", "processing", "manual_review"]);
    if (status === "manual_review") profileQuery = profileQuery.eq("manual_review_status", "pending");
    if (queryText) {
      const pattern = `%${escapeLike(queryText)}%`;
      profileQuery = profileQuery.or(`email.ilike.${pattern},full_name.ilike.${pattern},phone_masked.ilike.${pattern}`);
    }

    const { data: profiles, error: profileError, count } = await profileQuery;
    if (profileError) throw profileError;

    const userIds = (profiles ?? []).map((row) => String(row.user_id)).filter(Boolean);

    const [
      clientProfiles,
      requests,
      reviews,
      devices,
      riskScores,
      fraudEvents,
      verificationRequests,
      identityChecks,
      notes,
      actions,
      payments,
      stats
    ] = await Promise.all([
      userIds.length
        ? optionalQuery(supabase.from("svc_client_profiles").select("id,user_id,phone_verified,phone_verified_at,created_at,updated_at").in("user_id", userIds))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("svc_requests").select(REQUEST_COLUMNS).in("client_user_id", userIds).order("updated_at", { ascending: false }).limit(1200))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("svc_reviews").select(REVIEW_COLUMNS).in("client_user_id", userIds).order("created_at", { ascending: false }).limit(800))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("svc_user_devices").select(DEVICE_COLUMNS).in("user_id", userIds).order("last_seen_at", { ascending: false }).limit(800))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("risk_scores").select(RISK_COLUMNS).eq("subject_type", "user").in("subject_key", userIds).order("updated_at", { ascending: false }))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("fraud_events").select(FRAUD_COLUMNS).in("actor_user_id", userIds).order("created_at", { ascending: false }).limit(1200))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("customer_verification_requests").select(VERIFICATION_REQUEST_COLUMNS).in("user_id", userIds).order("created_at", { ascending: false }).limit(700))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("customer_identity_checks").select(IDENTITY_CHECK_COLUMNS).in("user_id", userIds).order("created_at", { ascending: false }).limit(700))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("customer_admin_notes").select(NOTE_COLUMNS).in("user_id", userIds).order("created_at", { ascending: false }).limit(300))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("customer_account_actions").select(ACTION_COLUMNS).in("user_id", userIds).order("created_at", { ascending: false }).limit(500))
        : Promise.resolve([]),
      userIds.length
        ? optionalQuery(supabase.from("payments").select("id,customer_id,status,is_test,created_at,total_amount").in("customer_id", userIds).order("created_at", { ascending: false }).limit(1200))
        : Promise.resolve([]),
      loadStats(supabase)
    ]);

    const clientProfileByUser = new Map(clientProfiles.map((row) => [String(row.user_id), row]));
    const requestsByUser = groupBy(requests, "client_user_id");
    const reviewsByUser = groupBy(reviews, "client_user_id");
    const devicesByUser = groupBy(devices, "user_id");
    const riskByUser = new Map(riskScores.map((row) => [String(row.subject_key), row]));
    const fraudByUser = groupBy(fraudEvents, "actor_user_id");
    const verificationByUser = groupBy(verificationRequests, "user_id");
    const checksByUser = groupBy(identityChecks, "user_id");
    const notesByUser = groupBy(notes, "user_id");
    const actionsByUser = groupBy(actions, "user_id");
    const paymentsByUser = groupBy(payments, "customer_id");

    const clients = (profiles ?? []).map((profile) => {
      const userId = String(profile.user_id);
      const userRequests = requestsByUser.get(userId) ?? [];
      const userReviews = reviewsByUser.get(userId) ?? [];
      const userDevices = devicesByUser.get(userId) ?? [];
      const userPayments = paymentsByUser.get(userId) ?? [];
      const userFraud = fraudByUser.get(userId) ?? [];
      const latestRisk = riskByUser.get(userId) ?? null;
      const completed = userRequests.filter((item) => String(item.status || "").toUpperCase() === "COMPLETED" || item.completed_at).length;
      const cancelled = userRequests.filter((item) => String(item.status || "").toUpperCase() === "CANCELLED" || item.cancelled_at).length;
      const paid = userPayments.filter((item) => ["APPROVED", "PAID", "COMPLETED", "succeeded", "approved"].includes(String(item.status || ""))).length;
      const chargebacks = userFraud.filter((item) => String(item.event_type || "").toLowerCase().includes("chargeback")).length;
      const riskScore = Math.max(Number(profile.risk_score ?? 0), Number(latestRisk?.current_score ?? 0));
      const flags = riskFlagsFromRows(profile, userFraud, latestRisk);
      const profilePhone = clientProfileByUser.get(userId) ?? {};

      return {
        ...profile,
        phone_verified: profile.phone_verified === true || profilePhone.phone_verified === true,
        risk_score: Number.isFinite(riskScore) ? Math.min(100, riskScore) : 0,
        risk_flags: flags,
        service_requests_count: Number(profile.service_requests_count ?? userRequests.length),
        completed_services_count: Math.max(Number(profile.completed_services_count ?? 0), completed),
        cancellations_count: Math.max(Number(profile.cancellations_count ?? 0), cancelled),
        successful_payments_count: Math.max(Number(profile.successful_payments_count ?? 0), paid),
        chargebacks_count: Math.max(Number(profile.chargebacks_count ?? 0), chargebacks),
        latest_risk_score: latestRisk,
        svc_client_profiles: profilePhone ? [profilePhone] : [],
        svc_requests: userRequests.slice(0, 80),
        svc_reviews: userReviews.slice(0, 80),
        svc_user_devices: userDevices.slice(0, 20),
        fraud_events: userFraud.slice(0, 80),
        customer_verification_requests: verificationByUser.get(userId)?.slice(0, 20) ?? [],
        customer_identity_checks: checksByUser.get(userId)?.slice(0, 20) ?? [],
        customer_admin_notes: notesByUser.get(userId)?.slice(0, 30) ?? [],
        customer_account_actions: actionsByUser.get(userId)?.slice(0, 40) ?? []
      };
    });

    return json({
      ok: true,
      clients,
      stats,
      pagination: {
        page,
        pageSize,
        total: count ?? clients.length,
        hasMore: page * pageSize < (count ?? clients.length)
      },
      filters: { status, query: queryText }
    });
  } catch (error) {
    console.error("[admin-list-clients]", error instanceof Error ? error.message : String(error));
    return json({ ok: false, error: "CLIENT_LIST_FAILED" }, 500);
  }
});
