import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { corsHeaders, fail, json } from "../_shared/payments/http.ts";
import { getPaymentProvider } from "../_shared/payments/providers.ts";

function envFlag(name: string, fallback = false) {
  const raw = Deno.env.get(name);
  if (raw == null) return fallback;
  return ["true", "1", "yes", "on"].includes(raw.toLowerCase());
}

function normalizeProviderName(value: string) {
  const provider = String(value || "mock").toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (provider === "mercado_pago") return "mercadopago";
  if (provider === "test") return "mock";
  return provider || "mock";
}

function paymentExecutionContext(providerName: string) {
  const environmentName = String(Deno.env.get("PAYMENT_ENVIRONMENT") ?? "test").toLowerCase();
  const paymentsRealEnabled = envFlag("PAYMENTS_REAL_ENABLED", false);
  const provider = normalizeProviderName(providerName);
  const isTest = provider === "mock" || environmentName !== "production" || !paymentsRealEnabled;
  return {
    provider,
    environment: isTest ? "sandbox" : "production",
    isTest,
    fiscalVisibility: isTest ? "excluded_from_accounting" : "fiscal_reportable",
  };
}

// Pago de la comision adeudada por el prestador (modelo postpago, 40% de su tarifa).
// Crea un checkout con el proveedor configurado (Mercado Pago) por el saldo exacto.
// El webhook (context_type = COMMISSION_PAYMENT) salda la deuda y desbloquea al prestador.
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail("Method not allowed", 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL");
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return fail("Missing Supabase env", 500);

  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "").trim();
  if (!token) return fail("AUTH_REQUIRED", 401);

  const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);
  const { data: userData, error: userError } = await supabase.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return fail("Invalid JWT", 401, userError);

  const { data: provider, error: providerError } = await supabase
    .from("svc_providers")
    .select("id,user_id,full_name,commission_balance,commission_unpaid_jobs,commission_blocked")
    .eq("user_id", user.id)
    .maybeSingle();
  if (providerError) return fail("Provider lookup failed", 500, providerError);
  if (!provider) return fail("provider_not_found", 404);

  const balance = Math.round(Number(provider.commission_balance ?? 0) * 100) / 100;
  if (!(balance > 0)) return json({ ok: true, payment: null, nothing_due: true });

  const configuredProvider = Deno.env.get("PAYMENT_PROVIDER") ?? "mock";
  const ctx = paymentExecutionContext(configuredProvider);

  const { data: existing } = await supabase
    .from("payments")
    .select("*")
    .eq("context_type", "COMMISSION_PAYMENT")
    .eq("context_id", provider.id)
    .eq("is_test", ctx.isTest)
    .in("status", ["PENDING", "CHECKOUT_CREATED"])
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing && Number(existing.total_amount) === balance && existing.checkout_url) {
    return json({ ok: true, payment: existing, reused: true });
  }

  // Si habia un checkout viejo por otro monto (se sumo otro trabajo), se cancela para
  // liberar el indice unico de pago activo por contexto.
  if (existing) {
    await supabase
      .from("payments")
      .update({ status: "CANCELLED", cancelled_at: new Date().toISOString() })
      .eq("id", existing.id)
      .in("status", ["PENDING", "CHECKOUT_CREATED"]);
  }

  const { data: payment, error: insertError } = await supabase
    .from("payments")
    .insert({
      context_type: "COMMISSION_PAYMENT",
      context_id: provider.id,
      customer_id: user.id,
      provider_id: provider.id,
      total_amount: balance,
      platform_fee: balance,
      provider_amount: 0,
      currency: "ARS",
      status: "PENDING",
      provider_name: ctx.provider,
      payment_method: ctx.provider === "mock" ? "mock" : "card",
      payment_method_status: "intent_created",
      environment: ctx.environment,
      is_test: ctx.isTest,
      fiscal_visibility: ctx.fiscalVisibility,
      metadata_json: {
        kind: "commission_payment",
        provider_id: provider.id,
        unpaid_jobs: provider.commission_unpaid_jobs ?? 0,
        commission_balance: balance,
        fiscal_note: "Comision de intermediacion MIMIGO (40% de la tarifa del prestador).",
      },
    })
    .select("*")
    .single();

  if (insertError || !payment) return fail("Payment insert failed", 500, insertError);

  const gateway = getPaymentProvider(payment.provider_name);
  let providerResult;
  try {
    providerResult = await gateway.createPaymentIntent({
      paymentId: payment.id,
      contextType: "COMMISSION_PAYMENT",
      contextId: provider.id,
      totalAmount: balance,
      platformFee: balance,
      providerAmount: 0,
      currency: "ARS",
      customerId: user.id,
      providerId: provider.id,
      description: "Comision MIMIGO por servicios completados",
      customerEmail: user.email ?? null,
    });
  } catch (gatewayError) {
    const message = gatewayError instanceof Error ? gatewayError.message : String(gatewayError);
    await supabase
      .from("payments")
      .update({
        payment_method_status: "provider_not_configured",
        raw_response: { error: "PAYMENT_PROVIDER_NOT_CONFIGURED", message },
      })
      .eq("id", payment.id);
    return fail("PAYMENT_PROVIDER_NOT_CONFIGURED", 503, { provider: payment.provider_name, message });
  }

  const { data: updated, error: updateError } = await supabase
    .from("payments")
    .update({
      status: providerResult.status === "PENDING" ? "CHECKOUT_CREATED" : providerResult.status,
      provider_name: providerResult.providerName,
      provider_payment_id: providerResult.providerPaymentId,
      checkout_url: providerResult.checkoutUrl,
      payment_method: providerResult.providerName === "mock" ? "mock" : "card",
      payment_method_status: "checkout_created",
      raw_response: providerResult.rawResponse,
    })
    .eq("id", payment.id)
    .select("*")
    .single();

  if (updateError) return fail("Payment provider update failed", 500, updateError);

  return json({ ok: true, payment: updated });
});
