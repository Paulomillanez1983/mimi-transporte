import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" }
  });
}

function normalize(value: unknown) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function clampInt(value: unknown, fallback: number, min: number, max: number) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

const ALLOWED_FILTERS = new Set(["all", "queue", "pending", "approved", "rejected", "blocked", "needs_resubmission"]);

function normalizeFilter(value: unknown) {
  const raw = normalize(value || "all");
  return ALLOWED_FILTERS.has(raw) ? raw : "all";
}

type ProviderRow = Record<string, unknown> & {
  svc_provider_profiles?: unknown;
  full_name?: string | null;
  email?: string | null;
};

// Misma logica que getProviderStatus() de admin-services-providers.js:
// blocked > rejected > needs_resubmission > approved > queue.
function providerBucket(provider: ProviderRow) {
  const profile = (Array.isArray(provider.svc_provider_profiles)
    ? provider.svc_provider_profiles[0]
    : provider.svc_provider_profiles) as Record<string, unknown> | undefined;
  const p = profile ?? {};
  const reviewStatus = normalize(p.review_status || p.kyc_status || provider.status);
  if (provider.blocked || reviewStatus === "blocked") return "blocked";
  if (reviewStatus === "rejected" || reviewStatus === "rechazado") return "rejected";
  if (reviewStatus === "needs_resubmission" || reviewStatus === "observado") return "needs_resubmission";
  if (provider.approved || ["approved", "aprobado", "manual_approved"].includes(reviewStatus)) return "approved";
  return "queue";
}

function alphaLetter(provider: ProviderRow) {
  const first = normalize(provider.full_name || provider.email || "").charAt(0).toUpperCase();
  return /[A-Z]/.test(first) ? first : "#";
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { status: 200, headers: corsHeaders });
  }

  if (!["GET", "POST"].includes(req.method)) {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
    const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return json({ error: "Missing Supabase environment variables" }, 500);
    }

    const authHeader = req.headers.get("Authorization") ?? "";

    if (!authHeader.startsWith("Bearer ")) {
      return json({ error: "Missing Authorization header" }, 401);
    }

    const token = authHeader.replace("Bearer ", "").trim();

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

    const {
      data: { user },
      error: authError
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return json({ error: "Invalid JWT", details: authError }, 401);
    }

    const { data: adminUser, error: adminError } = await supabase
      .from("admin_users")
      .select("user_id,active")
      .eq("user_id", user.id)
      .eq("active", true)
      .maybeSingle();

    if (adminError || !adminUser) {
      return json({
        error: "Forbidden",
        details: adminError
      }, 403);
    }

    let body: Record<string, unknown> = {};
    if (req.method === "POST") {
      try {
        body = (await req.json()) ?? {};
      } catch {
        body = {};
      }
    } else {
      const url = new URL(req.url);
      body = Object.fromEntries(url.searchParams.entries());
    }

    const page = clampInt(body.page, 1, 1, 10000);
    const pageSize = clampInt(body.pageSize ?? body.page_size, 30, 10, 100);
    const status = normalizeFilter(body.status ?? body.filter);
    const query = normalize(body.query ?? body.q ?? "");

    const { data, error } = await supabase
      .from("svc_providers")
      .select(`
        id,
        user_id,
        full_name,
        email,
        phone,
        avatar_url,
        approved,
        blocked,
        status,
        created_at,
        updated_at,
        svc_provider_profiles (
          bio,
          years_experience,
          kyc_status,
          review_status,
          ai_score,
          ai_score_label,
          review_required,
          risk_flags,
          reviewed_at
        ),
        svc_provider_documents (
          id,
          document_type,
          storage_path,
          storage_bucket,
          review_status,
          review_notes,
          reviewed_at,
          metadata_json,
          created_at
        )
      `)
      .order("created_at", { ascending: false });

    if (error) {
      return json({
        error: "No se pudieron listar prestadores.",
        details: error
      }, 500);
    }

    const rows = (data ?? []) as unknown as ProviderRow[];

    const stats = { total: rows.length, queue: 0, approved: 0, rejected: 0, blocked: 0, needs_resubmission: 0 };
    const withBucket = rows.map((row) => {
      const bucket = providerBucket(row);
      if (bucket === "queue") stats.queue += 1;
      else if (bucket === "approved") stats.approved += 1;
      else if (bucket === "rejected") stats.rejected += 1;
      else if (bucket === "blocked") stats.blocked += 1;
      else if (bucket === "needs_resubmission") stats.needs_resubmission += 1;
      return { row, bucket };
    });

    const matchesFilter = (bucket: string) => {
      if (status === "all") return true;
      if (status === "pending") return bucket === "queue";
      return bucket === status;
    };

    const filteredByStatus = withBucket.filter((item) => matchesFilter(item.bucket));

    const searched = query
      ? filteredByStatus.filter(({ row }) => {
          const haystack = normalize([row.full_name, row.email, row.phone].filter(Boolean).join(" "));
          return haystack.includes(query);
        })
      : filteredByStatus;

    // Carpetas alfabeticas: conteo sobre el resultado del filtro (antes de paginar).
    const letterCounts = new Map<string, number>();
    searched.forEach(({ row }) => {
      const letter = alphaLetter(row);
      letterCounts.set(letter, (letterCounts.get(letter) ?? 0) + 1);
    });
    const alphaBuckets = [...letterCounts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([letter, count]) => ({ letter, queue: count, count }));

    const total = searched.length;
    const from = (page - 1) * pageSize;
    const providers = searched.slice(from, from + pageSize).map((item) => item.row);

    return json({
      ok: true,
      providers,
      stats,
      alphaBuckets,
      pagination: {
        page,
        pageSize,
        total,
        hasMore: page * pageSize < total
      },
      filters: { status, query }
    });
  } catch (error) {
    return json({
      error: error instanceof Error ? error.message : "Unexpected error"
    }, 500);
  }
});
