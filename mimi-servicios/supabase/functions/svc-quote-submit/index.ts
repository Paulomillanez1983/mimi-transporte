import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const FEE_PERCENT = 40;
const reply = (body: Record<string, unknown>, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

// El prestador envia su presupuesto (tarifa propia, sin IVA ni recargo) para un pedido QUOTE.
// El cliente vera: presupuesto + 40% de servicio MIMIGO = total a pagar al prestador.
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
  const requestId = String(body.request_id ?? body.requestId ?? "").trim();
  const amount = Math.round(Number(body.amount ?? 0) * 100) / 100;
  const etaText = String(body.eta_text ?? "").trim().slice(0, 120) || null;
  const notes = String(body.notes ?? "").trim().slice(0, 500) || null;

  if (!requestId) return reply({ ok: false, error: "request_id_required" }, 400);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 100000000) return reply({ ok: false, error: "invalid_amount" }, 400);

  const { data: provider } = await supabase
    .from("svc_providers")
    .select("id,user_id,commission_blocked")
    .eq("user_id", user.id)
    .maybeSingle();
  if (!provider) return reply({ ok: false, error: "provider_not_found" }, 404);
  if (provider.commission_blocked) return reply({ ok: false, error: "commission_debt_blocked" }, 403);

  const { data: request } = await supabase
    .from("svc_requests")
    .select("id,client_user_id,selected_provider_id,accepted_provider_id,status,currency")
    .eq("id", requestId)
    .maybeSingle();
  if (!request) return reply({ ok: false, error: "request_not_found" }, 404);
  if (request.selected_provider_id !== provider.id && request.accepted_provider_id !== provider.id) {
    return reply({ ok: false, error: "forbidden" }, 403);
  }
  if (["CANCELLED", "COMPLETED"].includes(String(request.status))) {
    return reply({ ok: false, error: "invalid_request_status" }, 409);
  }

  await supabase
    .from("svc_service_quotes")
    .update({ status: "EXPIRED", updated_at: new Date().toISOString() })
    .eq("request_id", requestId)
    .eq("status", "SENT");

  const { data: quote, error: insertError } = await supabase
    .from("svc_service_quotes")
    .insert({
      request_id: requestId,
      provider_id: provider.id,
      amount,
      currency: request.currency ?? "ARS",
      eta_text: etaText,
      notes,
      status: "SENT",
    })
    .select("*")
    .single();
  if (insertError || !quote) return reply({ ok: false, error: "quote_insert_failed", detail: insertError?.message }, 500);

  const fee = Math.round(amount * FEE_PERCENT) / 100;
  return reply({ ok: true, quote, platform_fee: fee, total_price: amount + fee, fee_percent: FEE_PERCENT });
});
