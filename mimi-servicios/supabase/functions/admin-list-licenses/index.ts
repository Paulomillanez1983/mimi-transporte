import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Lista las solicitudes de matricula de enfermeria para el admin, con URLs firmadas de la evidencia.
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ ok: false, error: "method_not_allowed" }, 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return reply({ ok: false, error: "missing_env" }, 500);

  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "").trim();
  if (!token) return reply({ ok: false, error: "AUTH_REQUIRED" }, 401);

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return reply({ ok: false, error: "invalid_jwt" }, 401);

  const { data: adminUser, error: adminError } = await supabase
    .from("admin_users")
    .select("user_id,active")
    .eq("user_id", user.id)
    .eq("active", true)
    .maybeSingle();
  if (adminError || !adminUser) return reply({ ok: false, error: "Forbidden" }, 403);

  const { data: licenses, error } = await supabase
    .from("svc_provider_licenses")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) return reply({ ok: false, error: "list_failed", detail: error.message }, 500);

  const providerIds = [...new Set((licenses || []).map((l) => l.provider_id).filter(Boolean))];
  const { data: providers } = providerIds.length
    ? await supabase.from("svc_providers").select("id,full_name,email,user_id").in("id", providerIds)
    : { data: [] };
  const providerMap = new Map((providers || []).map((p) => [p.id, p]));

  const enriched = [];
  for (const lic of licenses || []) {
    let providerEvidenceUrl: string | null = null;
    let adminEvidenceUrl: string | null = null;
    if (lic.provider_evidence_path) {
      const { data: s } = await supabase.storage.from("service-provider-documents").createSignedUrl(lic.provider_evidence_path, 3600);
      providerEvidenceUrl = s?.signedUrl ?? null;
    }
    if (lic.admin_evidence_path) {
      const { data: s } = await supabase.storage.from("service-provider-documents").createSignedUrl(lic.admin_evidence_path, 3600);
      adminEvidenceUrl = s?.signedUrl ?? null;
    }
    const p = providerMap.get(lic.provider_id) || {};
    enriched.push({ ...lic, provider_name: p.full_name || null, provider_email: p.email || null, provider_evidence_url: providerEvidenceUrl, admin_evidence_url: adminEvidenceUrl });
  }

  return reply({ ok: true, licenses: enriched });
});
