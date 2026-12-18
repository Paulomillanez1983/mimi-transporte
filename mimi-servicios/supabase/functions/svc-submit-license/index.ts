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

// El prestador envia su numero de matricula de enfermeria + (opcional) foto/captura del carnet.
// Queda PENDING: un admin la verifica a mano contra el registro oficial.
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

  const body = await req.json().catch(() => ({}));
  const licenseNumber = String(body.license_number ?? "").trim().slice(0, 40);
  const jurisdiction = String(body.jurisdiction ?? "Cordoba").trim().slice(0, 60) || "Cordoba";
  const registrySource = String(body.registry_source ?? "busqueda_publica").trim().slice(0, 60);
  if (!/^[A-Za-z0-9.\-\/ ]{3,40}$/.test(licenseNumber)) return reply({ ok: false, error: "invalid_license_number" }, 400);

  const { data: provider } = await supabase
    .from("svc_providers")
    .select("id,user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!provider) return reply({ ok: false, error: "provider_not_found" }, 404);

  let evidencePath: string | null = null;
  if (body.evidence_data_url) {
    const parsed = parseDataUrl(String(body.evidence_data_url));
    if (!parsed) return reply({ ok: false, error: "invalid_evidence_image" }, 400);
    if (parsed.bytes.length > 3 * 1024 * 1024) return reply({ ok: false, error: "evidence_too_large" }, 400);
    evidencePath = `licenses/${provider.id}/${Date.now()}.${parsed.ext}`;
    const { error: upErr } = await supabase.storage
      .from("service-provider-documents")
      .upload(evidencePath, parsed.bytes, { contentType: parsed.contentType, upsert: true });
    if (upErr) return reply({ ok: false, error: "evidence_upload_failed", detail: upErr.message }, 500);
  }

  const { data: row, error } = await supabase
    .from("svc_provider_licenses")
    .insert({
      provider_id: provider.id,
      license_type: "ENFERMERIA",
      license_number: licenseNumber,
      jurisdiction,
      registry_source: registrySource,
      provider_evidence_path: evidencePath,
      status: "PENDING",
    })
    .select("*")
    .single();
  if (error) return reply({ ok: false, error: "license_insert_failed", detail: error.message }, 500);

  return reply({ ok: true, license: row });
});
