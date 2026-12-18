// Lanzamiento: el prestador elige su rubro de una lista fija (los 4 servicios por hora activos),
// sin el buscador por texto ni "IA MIMI". Inyecta las tarjetas en el panel existente del
// formulario de servicio y deja que los handlers ya existentes (toggle-provider-suggestion) hagan el resto.
import { getSupabaseClient } from "./supabase.js";

let categoriesPromise = null;

async function loadActiveCategories() {
  if (!categoriesPromise) {
    categoriesPromise = (async () => {
      try {
        const c = getSupabaseClient();
        const { data } = await c.from("svc_categories").select("id,code,name,description").eq("active", true).order("sort_order", { ascending: true });
        return Array.isArray(data) ? data : [];
      } catch (_e) {
        return [];
      }
    })();
  }
  return categoriesPromise;
}

let scheduled = false;
async function ensureProviderCategories() {
  try {
    const form = document.querySelector("#providerBusinessForm");
    const box = (form || document).querySelector("#providerAiSuggestions");
    const panel = (form || document).querySelector("#providerAiSuggestionsPanel");
    if (!box || !panel) return;
    const cats = await loadActiveCategories();
    if (!cats.length) return;

    const existing = new Set(
      [...box.querySelectorAll("[data-provider-suggestion-card]")].map((el) => String(el.getAttribute("data-category-id") || ""))
    );
    for (const c of cats) {
      const id = String(c.id || "");
      if (existing.has(id)) continue;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "provider-suggestion-card";
      btn.setAttribute("data-provider-suggestion-card", "");
      btn.setAttribute("data-provider-business-action", "toggle-provider-suggestion");
      btn.setAttribute("data-category-id", id);
      btn.setAttribute("data-category-code", String(c.code || ""));
      btn.setAttribute("aria-pressed", "false");
      const strong = document.createElement("strong");
      strong.textContent = c.name || "Servicio";
      const span = document.createElement("span");
      span.textContent = c.description || "Elegí este rubro para ofrecerlo.";
      btn.appendChild(strong);
      btn.appendChild(span);
      box.appendChild(btn);
    }
    if (!box.querySelector(".provider-suggestions-heading")) {
      const head = document.createElement("div");
      head.className = "provider-suggestions-heading";
      head.innerHTML = "<strong>Elegí tu rubro</strong><span>Rubros disponibles para el lanzamiento (precio por hora).</span>";
      box.insertBefore(head, box.firstChild);
    }
    panel.hidden = false;
    panel.removeAttribute("hidden");
    panel.classList.add("is-visible");
    box.hidden = false;
    box.removeAttribute("hidden");
    const empty = (form || document).querySelector("#providerAiEmpty");
    if (empty) { empty.hidden = true; empty.setAttribute("hidden", ""); }
    document.querySelectorAll(".provider-flow-step-ai summary small").forEach((el) => {
      if (/MIMI/i.test(el.textContent || "")) el.textContent = "Elegí uno de los rubros disponibles.";
    });
  } catch (_e) { /* noop */ }
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => { scheduled = false; ensureProviderCategories(); }, 250);
}

const obs = new MutationObserver(schedule);
obs.observe(document.body, { childList: true, subtree: true });
setTimeout(schedule, 2000);
