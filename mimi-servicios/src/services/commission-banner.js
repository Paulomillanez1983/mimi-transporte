import { getSupabaseClient } from "./supabase.js";

const BANNER_ID = "mimi-commission-banner";
let client = null;

function money(value) {
  return "$" + Number(value || 0).toLocaleString("es-AR", { maximumFractionDigits: 0 });
}

function removeBanner() {
  document.getElementById(BANNER_ID)?.remove();
}

function renderBanner(provider) {
  const balance = Number(provider?.commission_balance || 0);
  if (!(balance > 0)) {
    removeBanner();
    return;
  }
  let el = document.getElementById(BANNER_ID);
  if (!el) {
    el = document.createElement("div");
    el.id = BANNER_ID;
    el.style.cssText =
      "position:fixed;left:12px;right:12px;bottom:86px;z-index:99999;background:#111827;color:#fff;" +
      "border-radius:14px;padding:14px 16px;box-shadow:0 10px 30px rgba(0,0,0,.35);display:flex;gap:12px;" +
      "align-items:center;justify-content:space-between;font-family:inherit;";
    document.body.appendChild(el);
  }
  const jobs = Number(provider?.commission_unpaid_jobs || 0);
  const blocked = Boolean(provider?.commission_blocked);
  const detail = blocked
    ? "Estás bloqueado para nuevas solicitudes hasta pagar la comisión."
    : `Trabajos impagos: ${jobs} de 2. Al llegar a 2 no recibís más solicitudes.`;

  el.innerHTML = "";
  const text = document.createElement("div");
  text.style.cssText = "font-size:13px;line-height:1.35;";
  const strong = document.createElement("strong");
  strong.style.cssText = "display:block;font-size:14px;margin-bottom:2px;";
  strong.textContent = `Comisión pendiente: ${money(balance)}`;
  const span = document.createElement("span");
  span.textContent = detail;
  text.appendChild(strong);
  text.appendChild(span);
  el.appendChild(text);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = "Pagar comisión";
  btn.style.cssText =
    "flex:0 0 auto;background:#16a34a;color:#fff;border:0;border-radius:10px;padding:10px 14px;" +
    "font-weight:700;cursor:pointer;font-size:14px;";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Abriendo...";
    try {
      const { data, error } = await client.functions.invoke("svc-commission-pay", { method: "POST", body: {} });
      if (error) throw error;
      if (data?.nothing_due) {
        await refresh();
        return;
      }
      const url = data?.payment?.checkout_url;
      if (!url) throw new Error("No pudimos generar el link de pago.");
      window.location.href = url;
    } catch (err) {
      console.error("[commission-banner]", err);
      window.alert("No pudimos iniciar el pago de la comisión. Reintentá en unos minutos.");
      btn.disabled = false;
      btn.textContent = "Pagar comisión";
    }
  });
  el.appendChild(btn);
}

async function refresh() {
  try {
    client = client || getSupabaseClient();
    if (!client) return;
    const { data: sessionData } = await client.auth.getSession();
    const uid = sessionData?.session?.user?.id;
    if (!uid) return;
    const { data: provider } = await client
      .from("svc_providers")
      .select("id,commission_balance,commission_unpaid_jobs,commission_blocked")
      .eq("user_id", uid)
      .maybeSingle();
    if (provider) renderBanner(provider);
  } catch (err) {
    console.error("[commission-banner] refresh", err);
  }
}

refresh();
setInterval(refresh, 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});
