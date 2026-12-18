import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// Prueba de vida basica (KYC): el cliente envia metricas del desafio de camara
// (frames analizados y movimiento detectado por diferencia entre cuadros).
// Guarda el pase por 30 minutos; svc-verify-provider-identity lo exige antes de procesar DNI+selfie.
const MIN_FRAMES = 8;
const MIN_MOTION = 0.008;
const MAX_MOTION = 0.6;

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
  const frames = Math.round(Number(body.frames ?? 0));
  const motion = Number(body.motion ?? 0);
  const method = String(body.method ?? "motion_frame_diff").slice(0, 40);

  if (!Number.isFinite(frames) || frames < MIN_FRAMES) {
    return reply({ ok: false, error: "liveness_not_enough_frames" }, 400);
  }
  if (!Number.isFinite(motion) || motion < MIN_MOTION || motion > MAX_MOTION) {
    return reply({ ok: false, error: "liveness_no_movement" }, 400);
  }

  const { data: provider } = await supabase
    .from("svc_providers")
    .select("id,user_id")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!provider) return reply({ ok: false, error: "provider_not_found" }, 404);

  const { data: row, error: insertError } = await supabase
    .from("svc_provider_liveness")
    .insert({
      provider_id: provider.id,
      method,
      score: Math.round(motion * 10000) / 100,
      frames,
      passed: true,
    })
    .select("id,created_at")
    .single();
  if (insertError) return reply({ ok: false, error: "liveness_insert_failed", detail: insertError.message }, 500);

  return reply({ ok: true, liveness_id: row.id, valid_until: new Date(new Date(row.created_at).getTime() + 30 * 60 * 1000).toISOString() });
});
