// Prueba de vida (KYC) para el prestador: abre la camara, pide un movimiento simple
// (girar la cabeza / acercarse) y mide movimiento entre cuadros con un canvas.
// Si hay movimiento suficiente, llama a svc-liveness-check y queda habilitado 30 minutos
// para correr svc-verify-provider-identity (DNI + selfie).
import { getSupabaseClient } from "./supabase.js";

const BTN_ID = "mimi-liveness-btn";
const OVERLAY_ID = "mimi-liveness-overlay";

function ensureButton() {
  if (document.getElementById(BTN_ID)) return;
  const btn = document.createElement("button");
  btn.id = BTN_ID;
  btn.type = "button";
  btn.textContent = "Prueba de vida";
  btn.style.cssText =
    "position:fixed;left:12px;bottom:150px;z-index:99997;background:#0f172a;color:#fff;border:0;" +
    "border-radius:999px;padding:8px 12px;font-size:12px;font-weight:700;cursor:pointer;opacity:.9;";
  btn.addEventListener("click", openOverlay);
  document.body.appendChild(btn);
}

function closeOverlay() {
  const overlay = document.getElementById(OVERLAY_ID);
  if (overlay) overlay.remove();
  if (window.__mimiLivenessStop) {
    try { window.__mimiLivenessStop(); } catch (_e) { /* noop */ }
    window.__mimiLivenessStop = null;
  }
}

function buildOverlay() {
  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.style.cssText =
    "position:fixed;inset:0;z-index:100000;background:rgba(0,0,0,.82);display:flex;align-items:center;" +
    "justify-content:center;padding:16px;font-family:inherit;";
  overlay.innerHTML = `
    <div style="background:#fff;border-radius:16px;padding:16px;max-width:360px;width:100%;text-align:center">
      <h3 style="margin:0 0 6px;font-size:16px">Prueba de vida</h3>
      <p id="mimi-liveness-status" style="margin:0 0 10px;font-size:13px;color:#374151">
        Tocate para abrir la camara. Despues gira la cabeza despacio de un lado al otro.
      </p>
      <div style="position:relative;background:#000;border-radius:12px;overflow:hidden;aspect-ratio:4/3">
        <video id="mimi-liveness-video" playsinline muted style="width:100%;height:100%;object-fit:cover"></video>
        <div id="mimi-liveness-ring" style="position:absolute;left:50%;top:50%;width:160px;height:160px;margin:-80px 0 0 -80px;border-radius:50%;border:3px dashed rgba(255,255,255,.7)"></div>
      </div>
      <div style="display:flex;gap:8px;margin-top:12px">
        <button type="button" id="mimi-liveness-start" style="flex:1;background:#2563eb;color:#fff;border:0;border-radius:10px;padding:10px;font-weight:700;cursor:pointer">Empezar</button>
        <button type="button" id="mimi-liveness-close" style="flex:0 0 auto;background:#e5e7eb;color:#111827;border:0;border-radius:10px;padding:10px 14px;font-weight:700;cursor:pointer">Cerrar</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector("#mimi-liveness-close").addEventListener("click", closeOverlay);
  overlay.querySelector("#mimi-liveness-start").addEventListener("click", () => startChallenge(overlay));
}

function openOverlay() {
  if (document.getElementById(OVERLAY_ID)) return;
  buildOverlay();
}

async function startChallenge(overlay) {
  const status = overlay.querySelector("#mimi-liveness-status");
  const video = overlay.querySelector("#mimi-liveness-video");
  const startBtn = overlay.querySelector("#mimi-liveness-start");
  startBtn.disabled = true;
  startBtn.textContent = "Grabando...";
  status.textContent = "Mira a la camara y gira la cabeza despacio de un lado al otro.";

  let stream = null;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: 320, height: 240 },
      audio: false,
    });
    video.srcObject = stream;
    await video.play();
  } catch (err) {
    console.error("[liveness] camara", err);
    status.textContent = "No pudimos abrir la camara. Revisa los permisos del navegador.";
    startBtn.disabled = false;
    startBtn.textContent = "Reintentar";
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.width = 48;
  canvas.height = 36;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let prev = null;
  let frames = 0;
  let sumDiff = 0;
  let maxDiff = 0;
  let finished = false;

  const stop = () => {
    finished = true;
    if (stream) stream.getTracks().forEach((t) => t.stop());
  };
  window.__mimiLivenessStop = stop;

  const started = Date.now();
  const tick = async () => {
    if (finished) return;
    try {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      if (prev) {
        let diff = 0;
        for (let i = 0; i < data.length; i += 4) {
          diff += Math.abs(data[i] - prev[i]) + Math.abs(data[i + 1] - prev[i + 1]) + Math.abs(data[i + 2] - prev[i + 2]);
        }
        const normalized = diff / ((data.length / 4) * 3 * 255);
        sumDiff += normalized;
        if (normalized > maxDiff) maxDiff = normalized;
        frames += 1;
      }
      prev = data;
    } catch (err) {
      console.error("[liveness] frame", err);
    }
    const elapsed = Date.now() - started;
    if ((frames >= 22 && maxDiff >= 0.03) || elapsed > 7000) {
      await finish();
      return;
    }
    setTimeout(tick, 130);
  };

  const finish = async () => {
    stop();
    const motion = frames > 0 ? sumDiff / frames : 0;
    try {
      if (frames < 8 || maxDiff < 0.03) {
        status.textContent = "No detectamos movimiento. Reintenta girando la cabeza despacio.";
        startBtn.disabled = false;
        startBtn.textContent = "Reintentar";
        return;
      }
      status.textContent = "Verificando...";
      const client = getSupabaseClient();
      const { data, error } = await client.functions.invoke("svc-liveness-check", {
        method: "POST",
        body: { frames, motion, method: "motion_frame_diff" },
      });
      if (error) throw error;
      if (!data?.ok) throw new Error(data?.error || "liveness_failed");
      status.textContent = "Listo. Prueba de vida aprobada por 30 minutos. Ya podes verificar tu DNI y selfie.";
      startBtn.style.display = "none";
    } catch (err) {
      console.error("[liveness] submit", err);
      status.textContent = "No pudimos registrar la prueba. Reintenta.";
      startBtn.disabled = false;
      startBtn.textContent = "Reintentar";
    }
  };

  setTimeout(tick, 200);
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
