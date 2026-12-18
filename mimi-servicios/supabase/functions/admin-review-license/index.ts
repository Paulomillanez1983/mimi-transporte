import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function parseDataUrl(dataUrl: string): { bytes: Uint8Array; contentType: string; ext: string } | null {
  const m = /^data:(image\/(?:jpeg|jpg|png|webp));base64,(.+)$/i.exec(String(dataUrl || "").trim());
  if (!m) return null;
  const rawType = m[1].toLowerCase();
  const contentType = rawType === "image/jpg" ? "image/jpeg" : rawType;
  let bin: string;
  try { bin = atob(m[2]); } catch (_e) { return null; }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : "jpg";
  return { bytes, contentType, ext };
}

// El admin aprueba o rechaza la matricula de enfermeria. Queda registro de quien verifico,
// cuando, que decia la consulta oficial y la captura adjunta.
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

  const body = await req.json().catch(() => ({}));
  const licenseId = String(body.license_id ?? "").trim();
  const action = String(body.action ?? "").trim().toLowerCase();
  if (!licenseId) return reply({ ok: false, error: "license_id_required" }, 400);
  if (!["approve", "reject"].includes(action)) return reply({ ok: false, error: "invalid_action" }, 400);

  const registrySource = String(body.registry_source ?? "").trim().slice(0, 80) || null;
  const registryUrl = String(body.registry_url ?? "").trim().slice(0, 400) || null;
  const registryResultText = String(body.registry_result_text ?? "").trim().slice(0, 500) || null;
  const notes = String(body.notes ?? "").trim().slice(0, 500) || null;

  if (action === "approve" && !registryResultText) {
    return reply({ ok: false, error: "registry_result_required" }, 400);
  }

  const { data: current, error: findError } = await supabase
    .from("svc_provider_licenses")
    .select("*")
    .eq("id", licenseId)
    .maybeSingle();
  if (findError || !current) return reply({ ok: false, error: "license_not_found" }, 404);

  let adminEvidencePath: string | null = current.admin_evidence_path ?? null;
  if (body.admin_evidence_data_url) {
    const parsed = parseDataUrl(String(body.admin_evidence_data_url));
    if (!parsed) return reply({ ok: false, error: "invalid_evidence_image" }, 400);
    if (parsed.bytes.length > 3 * 1024 * 1024) return reply({ ok: false, error: "evidence_too_large" }, 400);
    adminEvidencePath = `licenses-admin/${licenseId}-${Date.now()}.${parsed.ext}`;
    const { error: upErr } = await supabase.storage
      .from("service-provider-documents")
      .upload(adminEvidencePath, parsed.bytes, { contentType: parsed.contentType, upsert: true });
    if (upErr) return reply({ ok: false, error: "evidence_upload_failed", detail: upErr.message }, 500);
  }

  if (action === "approve" && !adminEvidencePath && !current.provider_evidence_path) {
    return reply({ ok: false, error: "evidence_required" }, 400);
  }

  const now = new Date().toISOString();
  const { data: updated, error: updError } = await supabase
    .from("svc_provider_licenses")
    .update({
      status: action === "approve" ? "VERIFIED" : "REJECTED",
      registry_source: registrySource ?? current.registry_source,
      registry_url: registryUrl,
      registry_result_text: registryResultText,
      review_notes: notes,
      admin_evidence_path: adminEvidencePath,
      verified_at: now,
      verified_by: user.id,
      verified_by_email: user.email ?? null,
      updated_at: now,
    })
    .eq("id", licenseId)
    .select("*")
    .single();
  if (updError) return reply({ ok: false, error: "license_update_failed", detail: updError.message }, 500);

  return reply({ ok: true, license: updated });
});
