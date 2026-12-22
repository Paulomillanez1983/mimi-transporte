// Wizard "paso a paso" para publicar un servicio en el panel del prestador.
// Muestra un solo paso a la vez: 1) rubro  2) precio y modalidad  3) zona  4) publicar.
// No toca la logica de guardado: solo controla que paso del composer se ve y valida antes de avanzar.
const STYLE_ID = "mimi-wizard-style";
let lastForm = null;
let stepIndex = 0;
let hadForm = true;
let wizardMsg = "";
let scheduled = false;

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const st = document.createElement("style");
  st.id = STYLE_ID;
  st.textContent = `
    .pw-hidden { display: none !important; }
    #providerWizardNav { position: static; z-index: 40; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 14px 0 6px; padding: 10px 12px; background: #111827; color: #fff; border-radius: 14px; box-shadow: 0 8px 22px rgba(0,0,0,.28); }
    #providerWizardNav .pw-step { flex: 1; min-width: 140px; font-size: 12px; line-height: 1.3; }
    #providerWizardNav .pw-step b { display: block; font-size: 14px; }
    #providerWizardNav button { border: 0; border-radius: 10px; padding: 10px 14px; font-weight: 800; font-size: 13px; cursor: pointer; }
    #providerWizardNav .pw-next { background: #2563eb; color: #fff; }
    #providerWizardNav .pw-prev { background: #374151; color: #fff; }
    #providerWizardNav .pw-msg { flex: 1 0 100%; background: #fef3c7; color: #7c2d12; border: 1px solid #f59e0b; border-radius: 10px; padding: 8px 10px; font-size: 12px; font-weight: 700; }
    details.provider-flow-step-ai.pw-step-rubro > summary,
    details.provider-flow-step-ai.pw-step-rubro > :not(#pwRubroPicker) { display: none !important; }
    #pwRubroPicker { margin: 4px 0 8px; }
    #pwRubroPicker h4 { margin: 0 0 4px; font-size: 16px; font-weight: 800; }
    #pwRubroPicker p { margin: 0 0 10px; font-size: 13px; opacity: .75; }
    #pwRubroPicker .pw-rubro-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 8px; }
    #pwRubroPicker .pw-rubro-btn { text-align: left; border: 2px solid #e5e7eb; background: #fff; border-radius: 12px; padding: 12px; font-size: 14px; font-weight: 700; cursor: pointer; }
    #pwRubroPicker .pw-rubro-btn.is-picked { border-color: #2563eb; background: #eff6ff; }
  `;
  document.head.appendChild(st);
}

function getParts(form) {
  const parts = [];
  const ai = form.querySelector("details.provider-flow-step-ai");
  if (ai) parts.push({ key: "rubro", el: ai, label: "Elegí el rubro" });
  const det = form.querySelector("details.provider-flow-step-details");
  if (det) parts.push({ key: "precio", el: det, label: "Precio y modalidad" });
  const prof = form.querySelector("details.provider-profile-details");
  if (prof) parts.push({ key: "zona", el: prof, label: "Zona y perfil" });
  return parts;
}

function validateStep(form, key) {
  if (key === "rubro") {
    // La tarjeta puede perder la clase is-selected cuando el formulario se redibuja,
    // pero la seleccion queda guardada en el form (categoryActive:* y offering:0:categoryId).
    // Cualquiera de las tres señales vale como rubro elegido.
    const selectedCards = form.querySelectorAll("[data-provider-suggestion-card].is-selected").length;
    const checkedCategories = form.querySelectorAll("[name^='categoryActive:']:checked").length;
    const hiddenCategoryId = String(form.querySelector("[name='offering:0:categoryId']")?.value || "").trim();
    const pickedByWizard = form.querySelectorAll("#pwRubroPicker .pw-rubro-btn.is-picked").length;
    if (!selectedCards && !checkedCategories && !hiddenCategoryId && !pickedByWizard) {
      return { ok: false, msg: "Primero tocá una tarjeta de rubro (por ejemplo Limpieza de casa) y después Siguiente." };
    }
    return { ok: true };
  }
  if (key === "precio") {
    const title = form.querySelector("[name='offering:0:title']");
    if (!title || !String(title.value || "").trim()) {
      return { ok: false, msg: "Escribí el nombre público del servicio para continuar.", focus: title };
    }
    const pm = String(form.querySelector("[name='offering:0:pricingModel']")?.value || "").toUpperCase();
    if (pm === "QUOTE") return { ok: true };
    const priceEl = form.querySelector("[data-provider-price-input]");
    const raw = String(priceEl?.value || "").replace(/\./g, "").replace(",", ".").trim();
    const value = Number(raw);
    if (!(value > 0)) {
      const label = form.querySelector("[data-provider-price-label]")?.textContent?.trim() || "precio";
      return { ok: false, msg: `Cargá el campo "${label}" (obligatorio) para continuar.`, focus: priceEl };
    }
    return { ok: true };
  }
  return { ok: true };
}

function renderRubroPicker(form, ai, isRubroStep) {
  if (!ai) return;
  ai.classList.toggle("pw-step-rubro", isRubroStep);
  let picker = ai.querySelector("#pwRubroPicker");
  if (!isRubroStep) { if (picker) picker.remove(); return; }
  const select = form.querySelector("[name='offering:0:categoryId']");
  if (!select) return;
  const options = [...select.options].filter((o) => o.value && o.value.trim());
  if (!options.length) return;
  if (!picker) {
    picker = document.createElement("div");
    picker.id = "pwRubroPicker";
    ai.appendChild(picker);
  }
  const current = String(select.value || "").trim();
  const sig = options.map((o) => o.value + ":" + o.textContent).join("|") + "#" + current;
  if (picker.dataset.pwSig === sig) return;
  picker.dataset.pwSig = sig;
  picker.innerHTML = `
    <h4>¿Qué rubro querés ofrecer?</h4>
    <p>Tocá el rubro que vas a prestar y después "Siguiente".</p>
    <div class="pw-rubro-grid">
      ${options.map((o) => `<button type="button" class="pw-rubro-btn${String(o.value) === current ? " is-picked" : ""}" data-pw-rubro="${o.value}">${o.textContent.replace(/</g, "&lt;")}</button>`).join("")}
    </div>
  `;
  picker.querySelectorAll("[data-pw-rubro]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.pwRubro;
      select.value = id;
      try { select.dispatchEvent(new Event("change", { bubbles: true })); } catch (_e) {}
      const title = form.querySelector("[name='offering:0:title']");
      if (title && !String(title.value || "").trim()) { title.value = btn.textContent.trim(); }
      form.querySelectorAll("[name^='categoryActive:']").forEach((input) => {
        input.checked = String(input.name).replace("categoryActive:", "") === id;
      });
      picker.querySelectorAll(".pw-rubro-btn").forEach((b) => b.classList.toggle("is-picked", b === btn));
      wizardMsg = "";
      picker.dataset.pwSig = "";
      apply(form);
    });
  });
}

function scrollWizardToTop(form) {
  try {
    let node = form?.parentElement;
    while (node && node !== document.body) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(`${style.overflowY} ${style.overflow}`) && node.scrollHeight > node.clientHeight + 8) {
        node.scrollTop = 0;
        return;
      }
      node = node.parentElement;
    }
    window.scrollTo({ top: 0, behavior: "auto" });
  } catch (_e) {}
}

function apply(form) {
  injectStyle();
  const parts = getParts(form);
  if (!parts.length) return;
  if (stepIndex > parts.length) stepIndex = parts.length;

  const isFinal = stepIndex >= parts.length;
  const ai = form.querySelector("details.provider-flow-step-ai");
  const det = form.querySelector("details.provider-flow-step-details");
  const addons = form.querySelector("details.provider-flow-step-addons");
  const prof = form.querySelector("details.provider-profile-details");
  const profWrap = prof?.closest("section.provider-profile-collapsible");

  [ai, det, prof, profWrap].forEach((el) => el && el.classList.add("pw-hidden"));
  if (addons) addons.classList.add("pw-hidden");

  if (!isFinal) {
    const cur = parts[stepIndex];
    const showEl = cur.key === "zona" && profWrap ? profWrap : cur.el;
    showEl.classList.remove("pw-hidden");
    cur.el.open = true;
  }
  renderRubroPicker(form, ai, !isFinal && parts[stepIndex].key === "rubro");

  const footer = form.querySelector(".provider-simple-footer");
  const saveBtn = form.querySelector(".provider-save-button");
  if (saveBtn) saveBtn.style.display = isFinal ? "" : "none";

  let nav = form.querySelector("#providerWizardNav");
  if (!nav) {
    nav = document.createElement("div");
    nav.id = "providerWizardNav";
    nav.setAttribute("role", "navigation");
    nav.setAttribute("aria-label", "Pasos para publicar el servicio");
    if (footer && footer.parentNode) footer.parentNode.insertBefore(nav, footer);
    else form.appendChild(nav);
  } else if (footer && nav.nextElementSibling !== footer) {
    footer.parentNode.insertBefore(nav, footer);
  }

  const sig = `${stepIndex}|${isFinal}|${parts.length}|${wizardMsg}`;
  if (nav.dataset.pwSig === sig) return;
  nav.dataset.pwSig = sig;

  if (isFinal) {
    nav.innerHTML = `
      <div class="pw-step"><b>Último paso</b><span>Revisá y tocá "Guardar y publicar servicio".</span></div>
      <button type="button" class="pw-prev" data-pw-prev>Atrás</button>
      ${wizardMsg ? `<div class="pw-msg">${wizardMsg}</div>` : ""}
    `;
  } else {
    const cur = parts[stepIndex];
    nav.innerHTML = `
      <div class="pw-step"><b>Paso ${stepIndex + 1} de ${parts.length}: ${cur.label}</b><span>Completalo y tocá Siguiente.</span></div>
      ${stepIndex > 0 ? `<button type="button" class="pw-prev" data-pw-prev>Atrás</button>` : ""}
      <button type="button" class="pw-next" data-pw-next>Siguiente</button>
      ${wizardMsg ? `<div class="pw-msg">${wizardMsg}</div>` : ""}
    `;
  }

  const nextBtn = nav.querySelector("[data-pw-next]");
  const prevBtn = nav.querySelector("[data-pw-prev]");
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      wizardMsg = "";
      stepIndex = Math.max(0, stepIndex - 1);
      apply(form);
      scrollWizardToTop(form);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      const res = validateStep(form, parts[stepIndex].key);
      if (!res.ok) {
        wizardMsg = res.msg || "Falta completar este paso.";
        if (res.focus) {
          try { res.focus.focus({ preventScroll: true }); } catch (_e) {}
          res.focus.classList.add("provider-field-missing");
          try { res.focus.scrollIntoView({ behavior: "smooth", block: "center" }); } catch (_e) {}
          res.focus.addEventListener("input", () => { res.focus.classList.remove("provider-field-missing"); }, { once: true });
        }
        apply(form);
        return;
      }
      wizardMsg = "";
      stepIndex = Math.min(parts.length, stepIndex + 1);
      apply(form);
      scrollWizardToTop(form);
      if (stepIndex < parts.length) {
        try { parts[stepIndex].el.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (_e) {}
      }
    });
  }
}

function ensure() {
  try {
    const form = document.getElementById("providerBusinessForm");
    if (!form) {
      hadForm = false;
      lastForm = null;
      return;
    }
    if (form !== lastForm) {
      const reopen = !hadForm;
      hadForm = true;
      lastForm = form;
      if (reopen) { stepIndex = 0; wizardMsg = ""; }
    }
    apply(form);
  } catch (_e) { /* noop */ }
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  window.setTimeout(() => { scheduled = false; ensure(); }, 220);
}

window.__mimiWizardGo = function (key) {
  const form = document.getElementById("providerBusinessForm");
  if (!form) return;
  const parts = getParts(form);
  const idx = parts.findIndex((p) => p.key === key);
  if (idx < 0) return;
  stepIndex = idx;
  wizardMsg = "";
  lastForm = form;
  hadForm = true;
  apply(form);
};

const obs = new MutationObserver(schedule);
obs.observe(document.body, { childList: true, subtree: true });
window.setTimeout(schedule, 1500);
