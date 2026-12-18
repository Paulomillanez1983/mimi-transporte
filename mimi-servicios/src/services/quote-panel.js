import { getSupabaseClient } from "./supabase.js";

const PANEL_ID = "mimi-quote-panel";
const FEE = 0.4;
const isProvider = location.pathname.includes("prestador");
let client = null;

const money = (v) => "$" + Number(v || 0).toLocaleString("es-AR", { maximumFractionDigits: 0 });

function isQuoteRequest(request) {
  const sd = request?.metadata_json?.service_details || {};
  return sd.pricing_model === "QUOTE" || sd.pricing?.model === "QUOTE" || sd.requires_provider_quote === true;
}

function panel() {
  let el = document.getElementById(PANEL_ID);
  if (!el) {
    el = document.createElement("div");
    el.id = PANEL_ID;
    el.style.cssText =
      "position:fixed;top:70px;left:12px;right:12px;z-index:99998;display:flex;flex-direction:column;gap:8px;";
    document.body.appendChild(el);
  }
  return el;
}

function hidePanel() {
  document.getElementById(PANEL_ID)?.remove();
}

function card(html) {
  const div = document.createElement("div");
  div.style.cssText =
    "background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:12px 14px;" +
    "box-shadow:0 8px 24px rgba(0,0,0,.18);font-size:13px;line-height:1.4;color:#111827;";
  div.innerHTML = html;
  return div;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function initProvider(uid) {
  const { data: provider } = await client.from("svc_providers").select("id,commission_blocked").eq("user_id", uid).maybeSingle();
  if (!provider) return;
  const { data: requests } = await client
    .from("svc_requests")
    .select("id,status,metadata_json,client_user_id,accepted_provider_id,selected_provider_id,provider_price_snapshot")
    .or(`accepted_provider_id.eq.${provider.id},selected_provider_id.eq.${provider.id}`)
    .not("status", "in", '("COMPLETED","CANCELLED")')
    .order("created_at", { ascending: false })
    .limit(5);
  const pending = (requests || []).filter((r) => isQuoteRequest(r) && !Number(r.provider_price_snapshot || 0));
  if (!pending.length) {
    hidePanel();
    return;
  }
  const ids = pending.map((r) => r.id);
  const { data: quotes } = await client
    .from("svc_service_quotes")
    .select("request_id,amount,status,eta_text")
    .in("request_id", ids)
    .eq("status", "SENT");
  const sent = new Map((quotes || []).map((q) => [q.request_id, q]));

  const el = panel();
  el.innerHTML = "";
  for (const request of pending) {
    const existing = sent.get(request.id);
    if (existing) {
      const c = card(
        `<strong>Presupuesto enviado: ${money(existing.amount)}</strong><br>` +
          `<span>Total para el cliente: <b>${money(existing.amount * (1 + FEE))}</b> (incluye 40% de servicio MIMIGO). Esperando que lo acepte.</span>`
      );
      el.appendChild(c);
      continue;
    }
    const c = card(
      `<strong>Pedido a cotizar</strong><br>` +
        `<span>Indicá tu precio por el trabajo completo (a eso el cliente sumará el 40% de servicio).</span>` +
        `<div style="display:flex;gap:8px;margin-top:8px;align-items:center">` +
        `<input type="number" min="1" step="100" placeholder="Monto $" data-quote-amount style="flex:1;min-width:0;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:14px">` +
        `<button type="button" data-quote-send style="background:#2563eb;color:#fff;border:0;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Enviar presupuesto</button>` +
        `</div>`
    );
    c.querySelector("[data-quote-send]").addEventListener("click", async (ev) => {
      const btn = ev.currentTarget;
      const input = c.querySelector("[data-quote-amount]");
      const amount = Number(input.value);
      if (!(amount > 0)) {
        window.alert("Ingresá un monto mayor a 0.");
        return;
      }
      btn.disabled = true;
      btn.textContent = "Enviando...";
      try {
        const { data, error } = await client.functions.invoke("svc-quote-submit", {
          method: "POST",
          body: { request_id: request.id, amount },
        });
        if (error) throw error;
        if (!data?.ok) throw new Error(data?.error || "quote_failed");
        await refresh();
      } catch (err) {
        console.error("[quote-panel] submit", err);
        window.alert("No pudimos enviar el presupuesto. Reintentá.");
        btn.disabled = false;
        btn.textContent = "Enviar presupuesto";
      }
    });
    el.appendChild(c);
  }
}

async function initClient(uid) {
  const { data: requests } = await client
    .from("svc_requests")
    .select("id,status,metadata_json,provider_price_snapshot,total_price_snapshot,currency")
    .eq("client_user_id", uid)
    .not("status", "in", '("COMPLETED","CANCELLED")')
    .order("created_at", { ascending: false })
    .limit(1);
  const request = (requests || [])[0];
  if (!request || !isQuoteRequest(request)) {
    hidePanel();
    return;
  }
  const { data: quotes } = await client
    .from("svc_service_quotes")
    .select("id,amount,status,eta_text,expires_at")
    .eq("request_id", request.id)
    .in("status", ["SENT", "ACCEPTED"])
    .order("created_at", { ascending: false })
    .limit(1);
  const quote = (quotes || [])[0];
  if (!quote) {
    const el = panel();
    el.innerHTML = "";
    el.appendChild(
      card(`<strong>Pedido a cotizar</strong><br><span>Tu prestador te va a enviar un presupuesto desde la app. Cuando lo recibas, lo vas a poder aceptar acá.</span>`)
    );
    return;
  }
  if (quote.status === "ACCEPTED") {
    hidePanel();
    return;
  }
  const total = Number(quote.amount) * (1 + FEE);
  const el = panel();
  el.innerHTML = "";
  const c = card(
    `<strong>Presupuesto recibido: ${money(quote.amount)}</strong><br>` +
      `<span>Total a pagar al prestador: <b>${money(total)}</b> (incluye 40% de servicio MIMIGO).</span>` +
      `<div style="margin-top:8px"><button type="button" data-quote-accept style="background:#16a34a;color:#fff;border:0;border-radius:8px;padding:9px 12px;font-weight:700;cursor:pointer">Aceptar presupuesto</button></div>`
  );
  c.querySelector("[data-quote-accept]").addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "Aceptando...";
    try {
      const { data, error } = await client.functions.invoke("svc-quote-accept", {
        method: "POST",
        body: { quote_id: quote.id },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || "accept_failed");
      window.alert(`Presupuesto aceptado. Total a pagar al prestador: ${money(data.total_price || total)}.`);
      window.location.reload();
    } catch (err) {
      console.error("[quote-panel] accept", err);
      window.alert("No pudimos aceptar el presupuesto. Reintentá.");
      btn.disabled = false;
      btn.textContent = "Aceptar presupuesto";
    }
  });
  el.appendChild(c);
}

async function refresh() {
  try {
    client = client || getSupabaseClient();
    if (!client) return;
    const { data: sessionData } = await client.auth.getSession();
    const uid = sessionData?.session?.user?.id;
    if (!uid) return;
    if (isProvider) await initProvider(uid);
    else await initClient(uid);
  } catch (err) {
    console.error("[quote-panel] refresh", err);
  }
}

refresh();
setInterval(refresh, 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
