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

// El cliente acepta el presupuesto del prestador. Deja el pedido con los snapshots
// definitivos: tarifa del prestador + 40% MIMIGO = total que el cliente paga al prestador.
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
  const quoteId = String(body.quote_id ?? body.quoteId ?? "").trim();
  if (!quoteId) return reply({ ok: false, error: "quote_id_required" }, 400);

  const { data: quote } = await supabase
    .from("svc_service_quotes")
    .select("*")
    .eq("id", quoteId)
    .maybeSingle();
  if (!quote) return reply({ ok: false, error: "quote_not_found" }, 404);
  if (String(quote.status) !== "SENT") return reply({ ok: false, error: "quote_not_pending", status: quote.status }, 409);
  if (quote.expires_at && new Date(quote.expires_at).getTime() < Date.now()) {
    return reply({ ok: false, error: "quote_expired" }, 409);
  }

  const { data: request } = await supabase
    .from("svc_requests")
    .select("id,client_user_id,status,metadata_json,currency")
    .eq("id", quote.request_id)
    .maybeSingle();
  if (!request) return reply({ ok: false, error: "request_not_found" }, 404);
  if (request.client_user_id !== user.id) return reply({ ok: false, error: "forbidden" }, 403);
  if (["CANCELLED", "COMPLETED"].includes(String(request.status))) {
    return reply({ ok: false, error: "invalid_request_status" }, 409);
  }

  const amount = Math.round(Number(quote.amount) * 100) / 100;
  const fee = Math.round(amount * FEE_PERCENT) / 100;
  const total = amount + fee;
  const now = new Date().toISOString();

  const { error: quoteError } = await supabase
    .from("svc_service_quotes")
    .update({ status: "ACCEPTED", updated_at: now })
    .eq("id", quote.id)
    .eq("status", "SENT");
  if (quoteError) return reply({ ok: false, error: "quote_update_failed" }, 500);

  const metadata = (request.metadata_json && typeof request.metadata_json === "object") ? request.metadata_json : {};
  const serviceDetails = (metadata.service_details && typeof metadata.service_details === "object") ? metadata.service_details : {};
  const nextMetadata = {
    ...metadata,
    service_details: {
      ...serviceDetails,
      accepted_quote: {
        quote_id: quote.id,
        provider_amount: amount,
        platform_fee: fee,
        total: total,
        fee_percent: FEE_PERCENT,
        accepted_at: now,
      },
    },
  };

  const { error: requestError } = await supabase
    .from("svc_requests")
    .update({
      provider_price_snapshot: amount,
      platform_fee_snapshot: fee,
      total_price_snapshot: total,
      metadata_json: nextMetadata,
      updated_at: now,
    })
    .eq("id", request.id);
  if (requestError) return reply({ ok: false, error: "request_update_failed", detail: requestError.message }, 500);

  return reply({
    ok: true,
    quote_id: quote.id,
    request_id: request.id,
    provider_price: amount,
    platform_fee: fee,
    total_price: total,
    fee_percent: FEE_PERCENT,
  });
});
