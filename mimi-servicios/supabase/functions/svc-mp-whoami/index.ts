import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { json } from "../_shared/payments/http.ts";

// Diagnostico: confirma contra Mercado Pago a que cuenta pertenece el
// MERCADOPAGO_ACCESS_TOKEN configurado (id, nickname, email, pais) y en que modo
// esta corriendo la plataforma. Solo lectura; no crea preferencias ni cobra nada.
serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*" } });
  const token = Deno.env.get("MERCADOPAGO_ACCESS_TOKEN") || "";
  if (!token) return json({ ok: false, error: "mp_token_missing" }, 500);
  try {
    const r = await fetch("https://api.mercadopago.com/users/me", {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await r.json().catch(() => ({}));
    return json({
      ok: r.ok,
      status: r.status,
      payment_provider: Deno.env.get("PAYMENT_PROVIDER") || null,
      payment_environment: Deno.env.get("PAYMENT_ENVIRONMENT") || null,
      payments_real_enabled: Deno.env.get("PAYMENTS_REAL_ENABLED") || null,
      webhook_secret_configured: Boolean(Deno.env.get("MERCADOPAGO_WEBHOOK_SECRET")),
      account: r.ok
        ? {
          id: data.id ?? null,
          nickname: data.nickname ?? null,
          email: data.email ?? null,
          first_name: data.first_name ?? null,
          last_name: data.last_name ?? null,
          country_id: data.country_id ?? null,
          site_id: data.site_id ?? null,
        }
        : null,
      mp_error: r.ok ? null : (data?.message || data?.error || null),
    }, r.ok ? 200 : 502);
  } catch (error) {
    return json({ ok: false, error: String((error as Error)?.message || error) }, 502);
  }
});
