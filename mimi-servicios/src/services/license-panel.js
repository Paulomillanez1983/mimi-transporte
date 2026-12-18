// Matrícula de enfermería (verificación manual por un admin).
// Botón flotante en el panel del prestador: muestra estado y permite enviar número de matrícula + foto/captura.
import { getSupabaseClient } from "./supabase.js";

const BTN_ID = "mimi-license-btn";
const OVERLAY_ID = "mimi-license-overlay";
let client = null;

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function fileToDataUrl(file, maxSize = 1280, quality = 0.72) {
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ""));
    fr.onerror = () => reject(new Error("read_failed"));
    fr.readAsDataURL(file);
  });
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("image_invalid"));
    i.src = dataUrl;
  });
  const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(img.width * scale);
  canvas.height = Math.round(img.height * scale);
  canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function currentProviderId() {
  const { data: s } = await client.auth.getSession();
  const uid = s?.session?.user?.id;
  if (!uid) return null;
  const { data: p } = await client.from("svc_providers").select("id").eq("user_id", uid).maybeSingle();
  return p?.id || null;
}

function statusLabel(status) {
  if (status === "VERIFIED") return '<span style="color:#15803d;font-weight:700">VERIFICADA</span>';
  if (status === "REJECTED") return '<span style="color:#b91c1c;font-weight:700">RECHAZADA</span>';
  return '<span style="color:#b45309;font-weight:700">EN REVISIÓN</span>';
}

function closeOverlay() {
  document.getElementById(OVERLAY_ID)?.remove();
}

async function openOverlay() {
  if (document.getElementById(OVERLAY_ID)) return;
  const providerId = await currentProviderId();
  if (!providerId) {
    window.alert("Completá tu perfil de prestador antes de enviar la matrícula.");
    return;
  }

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:100001;background:rgba(0,0,0,.82);display:flex;align-items:center;" +
    "justify-content:center;padding:16px;font-family:inherit;overflow:auto;";
  overlay.innerHTML = `
    <div style="background:#fff;border-radius:16px;padding:16px;max-width:420px;width:100%;color:#111827">
      <h3 style="margin:0 0 6px;font-size:16px">Matrícula de enfermería</h3>
      <p style="margin:0 0 10px;font-size:12px;color:#4b5563">
        La verificación es manual: un administrador contrasta tu matrícula con el registro oficial.
        Podés adjuntar una foto de tu carnet o captura de la consulta pública.
      </p>
      <div id="mimi-license-status" style="font-size:13px;margin-bottom:10px;color:#374151">Cargando estado...</div>
      <div style="display:flex;flex-direction:column;gap:8px">
        <input id="mimi-license-number" type="text" placeholder="Número de matrícula" maxlength="40"
          style="padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:14px">
        <select id="mimi-license-jurisd" style="padding:10px 12px;border:1px solid #d1d5db;border-radius:8px;font-size:14px">
          <option value="Córdoba">Córdoba</option>
          <option value="Nacional">Nacional</option>
          <option value="Otra provincia">Otra provincia</option>
        </select>
        <input id="mimi-license-file" type="file" accept="image/*" capture="environment"
          style="font-size:13px">
      </div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button type="button" id="mimi-license-send"
          style="flex:1;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:10px;font-weight:700;cursor:pointer">Enviar matrícula</button>
        <button type="button" id="mimi-license-close"
          style="background:#e5e7eb;color:#111827;border:0;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer">Cerrar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector("#mimi-license-close").addEventListener("click", closeOverlay);

  const statusBox = overlay.querySelector("#mimi-license-status");
  const sendBtn = overlay.querySelector("#mimi-license-send");

  async function refreshStatus() {
    const { data: rows } = await client
      .from("svc_provider_licenses")
      .select("id,license_number,jurisdiction,status,verified_at,verified_by_email,registry_result_text,review_notes,created_at")
      .eq("provider_id", providerId)
      .order("created_at", { ascending: false })
      .limit(1);
    const last = (rows || [])[0];
    if (!last) {
      statusBox.innerHTML = "Todavía no enviaste tu matrícula.";
      return;
    }
    let html = `<div>Último envío: <b>${esc(last.license_number)}</b> (${esc(last.jurisdiction)}) — ${statusLabel(last.status)}</div>`;
    if (last.status === "VERIFIED") {
      const when = last.verified_at ? new Date(last.verified_at).toLocaleString("es-AR") : "";
      html += `<div style="margin-top:4px;font-size:12px">Verificada el ${esc(when)} por ${esc(last.verified_by_email || "admin")}.
        Resultado de la consulta: <i>${esc(last.registry_result_text || "")}</i></div>`;
    }
    if (last.status === "REJECTED") {
      html += `<div style="margin-top:4px;font-size:12px;color:#b91c1c">Motivo: ${esc(last.review_notes || "sin detalle")}</div>`;
    }
    statusBox.innerHTML = html;
  }

  sendBtn.addEventListener("click", async () => {
    const number = overlay.querySelector("#mimi-license-number").value.trim();
    const jurisdiction = overlay.querySelector("#mimi-license-jurisd").value;
    const file = overlay.querySelector("#mimi-license-file").files?.[0];
    if (number.length < 3) {
      window.alert("Ingresá el número de matrícula.");
      return;
    }
    sendBtn.disabled = true;
    sendBtn.textContent = "Enviando...";
    try {
      let evidence = null;
      if (file) evidence = await fileToDataUrl(file);
      const { data, error } = await client.functions.invoke("svc-submit-license", {
        method: "POST",
        body: { license_number: number, jurisdiction, registry_source: "app", evidence_data_url: evidence },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || "license_failed");
      await refreshStatus();
      window.alert("Matrícula enviada. Queda en revisión manual por un administrador.");
    } catch (err) {
      console.error("[license-panel]", err);
      window.alert("No pudimos enviar la matrícula. Reintentá.");
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = "Enviar matrícula";
    }
  });

  await refreshStatus();
}

function ensureButton() {
  if (document.getElementById(BTN_ID)) return;
  const btn = document.createElement("button");
  btn.id = BTN_ID;
  btn.type = "button";
  btn.textContent = "Matrícula de enfermería";
  btn.style.cssText =
    "position:fixed;left:12px;bottom:214px;z-index:99996;background:#1d4ed8;color:#fff;border:0;" +
    "border-radius:999px;padding:8px 12px;font-size:12px;font-weight:700;cursor:pointer;opacity:.92;";
  btn.addEventListener("click", () => {
    client = client || getSupabaseClient();
    openOverlay().catch((e) => console.error(e));
  });
  document.body.appendChild(btn);
}

async function isEnfermeriaApplicant() {
  try {
    const c = getSupabaseClient();
    if (!c) return false;
    const { data: sess } = await c.auth.getSession();
    const uid = sess?.session?.user?.id;
    if (!uid) return false;
    const { data: prov } = await c.from("svc_providers").select("id").eq("user_id", uid).maybeSingle();
    if (!prov?.id) return false;
    const { data: lic } = await c.from("svc_provider_licenses").select("id").eq("provider_id", prov.id).limit(1);
    if (lic && lic.length) return true;
    const { data: cat } = await c.from("svc_categories").select("id").eq("code", "ENFERMERIA").maybeSingle();
    if (cat?.id) {
      const { data: off } = await c.from("svc_provider_service_offerings").select("id").eq("provider_id", prov.id).eq("category_id", cat.id).limit(1);
      if (off && off.length) return true;
    }
    return false;
  } catch (_e) { return false; }
}
async function maybeMount() {
  if (await isEnfermeriaApplicant()) ensureButton();
  else document.getElementById(BTN_ID)?.remove();
}
setTimeout(maybeMount, 1500);
setInterval(maybeMount, 30000);
