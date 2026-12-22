import supabaseAdminService from "./supabase-admin-client.js?v=2026.05.14.2";

// Catalogo Inteligente (solo lectura): templates de servicio, versiones, flags,
// servicios regulados y discovery de rubros nuevos.
// (El archivo faltaba en el repo: la seccion quedaba en "Cargando catalogo..." para siempre.)

function escapeHtml(value = "") {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatDate(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "-";
  return date.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

class AdminServiceCatalog {
  constructor() {
    this.list = document.getElementById("catalogTemplateList");
    this.detail = document.getElementById("catalogTemplateDetail");
    this.refreshBtn = document.getElementById("catalogRefreshBtn");
    this.badge = document.getElementById("catalogReadOnlyBadge");
    this.search = document.getElementById("catalogSearchInput");
    this.macroFilter = document.getElementById("catalogMacroFilter");
    this.familyFilter = document.getElementById("catalogFamilyFilter");
    this.riskFilter = document.getElementById("catalogRiskFilter");
    this.statusFilter = document.getElementById("catalogStatusFilter");
    this.flagsEl = document.getElementById("catalogFeatureFlagsList");
    this.regulatedEl = document.getElementById("catalogRegulatedList");
    this.discoveryEl = document.getElementById("catalogDiscoveryList");
    this.metrics = {
      templates: document.getElementById("catalogMetricTemplates"),
      regulated: document.getElementById("catalogMetricRegulated"),
      flagsOn: document.getElementById("catalogMetricFlagsOn"),
      discovery: document.getElementById("catalogMetricDiscovery")
    };
    this.templates = [];
    this.versions = [];
    this.flags = [];
    this.regulated = [];
    this.discovery = [];
    this.selectedId = null;
    this.loading = false;
    this._bound = false;
  }

  init() {
    if (this._bound) return;
    this._bound = true;
    this.refreshBtn?.addEventListener("click", () => this.load());
    [this.search, this.macroFilter, this.familyFilter, this.riskFilter, this.statusFilter].forEach((el) => {
      el?.addEventListener("input", () => this.renderList());
      el?.addEventListener("change", () => this.renderList());
    });
    this.list?.addEventListener("click", (event) => {
      const item = event.target.closest("[data-template-id]");
      if (!item) return;
      this.selectedId = item.dataset.templateId;
      this.renderList();
      this.renderDetail();
    });
  }

  setBadge(state) {
    if (!this.badge) return;
    this.badge.dataset.state = state;
    this.badge.textContent = state === "ready" ? "Read-only" : state === "error" ? "Error" : "Cargando";
  }

  async load() {
    if (this.loading) return;
    this.loading = true;
    this.setBadge("loading");
    if (this.list) this.list.innerHTML = '<div class="financial-empty">Cargando catalogo...</div>';
    try {
      await supabaseAdminService.waitForActiveAdmin?.();
      const client = supabaseAdminService.client;
      const [templates, versions, flags, regulated, discovery] = await Promise.all([
        client.from("svc_service_templates").select("*").order("name", { ascending: true }).limit(500),
        client.from("svc_service_template_versions").select("*").order("created_at", { ascending: false }).limit(500),
        client.from("svc_feature_flags").select("*").order("key", { ascending: true }).limit(200),
        client.from("svc_regulated_service_requirements").select("*").order("created_at", { ascending: false }).limit(500),
        client.from("svc_category_discovery_events").select("id,extracted_label,normalized_query,query,action,actor_type,source_context,confidence,created_at").order("created_at", { ascending: false }).limit(100)
      ]);
      const firstError = [templates, versions, flags, regulated, discovery].map((r) => r.error).find(Boolean);
      if (firstError) throw firstError;

      this.templates = templates.data ?? [];
      this.versions = versions.data ?? [];
      this.flags = flags.data ?? [];
      this.regulated = regulated.data ?? [];
      this.discovery = discovery.data ?? [];

      if (!this.templates.some((item) => String(item.id) === String(this.selectedId))) {
        this.selectedId = this.templates[0]?.id ?? null;
      }
      this.renderMetrics();
      this.fillFilters();
      this.renderList();
      this.renderDetail();
      this.renderFlags();
      this.renderRegulated();
      this.renderDiscovery();
      this.setBadge("ready");
    } catch (error) {
      console.error("[admin-service-catalog.load]", error);
      this.setBadge("error");
      if (this.list) {
        this.list.innerHTML = `
          <div class="admin-empty-state error">
            <p>No pudimos cargar el catalogo.</p>
            <small>${escapeHtml(error?.message || "Error desconocido")}</small>
            <button class="btn" type="button" id="catalogRetryBtn">Reintentar</button>
          </div>`;
        this.list.querySelector("#catalogRetryBtn")?.addEventListener("click", () => this.load());
      }
    } finally {
      this.loading = false;
    }
  }

  renderMetrics() {
    if (this.metrics.templates) this.metrics.templates.textContent = this.templates.length;
    if (this.metrics.regulated) this.metrics.regulated.textContent = this.regulated.length;
    if (this.metrics.flagsOn) this.metrics.flagsOn.textContent = this.flags.filter((f) => f.enabled).length;
    if (this.metrics.discovery) this.metrics.discovery.textContent = this.discovery.length;
  }

  fillFilters() {
    const fill = (select, values, label = "Todas") => {
      if (!select) return;
      const current = select.value;
      const options = [...new Set(values.filter(Boolean).map(String))].sort();
      select.innerHTML = `<option value="all">${label}</option>${options.map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`).join("")}`;
      if ([...select.options].some((o) => o.value === current)) select.value = current;
    };
    fill(this.macroFilter, this.templates.map((t) => t.macro_vertical), "Todas");
    fill(this.familyFilter, this.templates.map((t) => t.service_family), "Todas");
  }

  filteredTemplates() {
    const term = String(this.search?.value || "").trim().toLowerCase();
    const macro = this.macroFilter?.value || "all";
    const family = this.familyFilter?.value || "all";
    const risk = this.riskFilter?.value || "all";
    const status = this.statusFilter?.value || "all";
    return this.templates.filter((t) => {
      if (term && ![t.name, t.slug, t.service_family, t.macro_vertical].filter(Boolean).join(" ").toLowerCase().includes(term)) return false;
      if (macro !== "all" && String(t.macro_vertical) !== macro) return false;
      if (family !== "all" && String(t.service_family) !== family) return false;
      if (status === "active" && !t.is_active) return false;
      if (status === "inactive" && t.is_active) return false;
      if (risk === "regulated" && String(t.regulated_level || "none") === "none") return false;
      if (risk === "sensitive" && !t.sensitive_level) return false;
      if (risk === "safety" && !t.requires_admin_approval) return false;
      return true;
    });
  }

  renderList() {
    if (!this.list) return;
    const rows = this.filteredTemplates();
    if (!rows.length) {
      this.list.innerHTML = '<div class="financial-empty">Sin templates para este filtro.</div>';
      return;
    }
    this.list.innerHTML = rows
      .map((t) => {
        const active = String(t.id) === String(this.selectedId);
        const badges = [
          t.is_active ? "activo" : "inactivo",
          t.regulated_level && t.regulated_level !== "none" ? `regulado: ${t.regulated_level}` : "",
          t.macro_vertical || "",
          t.service_family || ""
        ].filter(Boolean);
        return `
          <button type="button" class="admin-catalog-row ${active ? "is-active" : ""}" data-template-id="${escapeHtml(t.id)}">
            <strong>${escapeHtml(t.name || t.slug || "Template")}</strong>
            <span>${badges.map((b) => `<em>${escapeHtml(b)}</em>`).join("")}</span>
          </button>`;
      })
      .join("");
  }

  renderDetail() {
    if (!this.detail) return;
    const template = this.templates.find((t) => String(t.id) === String(this.selectedId));
    if (!template) {
      this.detail.innerHTML = '<div class="financial-empty">Selecciona un template para ver detalle.</div>';
      return;
    }
    const versions = this.versions.filter((v) => String(v.service_template_id) === String(template.id));
    const regulated = this.regulated.filter((r) => String(r.service_template_id) === String(template.id));
    this.detail.innerHTML = `
      <h3>${escapeHtml(template.name || template.slug || "Template")}</h3>
      <div class="client-detail-badges">
        <span class="client-badge ${template.is_active ? "good" : ""}">${template.is_active ? "Activo" : "Inactivo"}</span>
        <span class="client-badge">${escapeHtml(template.macro_vertical || "sin vertical")}</span>
        <span class="client-badge">${escapeHtml(template.default_pricing_model || "sin pricing")}</span>
      </div>
      <div class="client-detail-section">
        <h3>Datos</h3>
        <div class="client-detail-grid">
          <span class="client-detail-stat">Slug: ${escapeHtml(template.slug || "-")}</span>
          <span class="client-detail-stat">Familia: ${escapeHtml(template.service_family || "-")}</span>
          <span class="client-detail-stat">Regulado: ${escapeHtml(template.regulated_level || "none")}</span>
          <span class="client-detail-stat">Aprobacion admin: ${template.requires_admin_approval ? "Si" : "No"}</span>
          <span class="client-detail-stat">Credenciales: ${template.requires_credentials ? "Si" : "No"}</span>
          <span class="client-detail-stat">Versiones: ${versions.length}</span>
        </div>
        <p>${escapeHtml(template.description || "")}</p>
      </div>
      <div class="client-detail-section">
        <h3>Versiones</h3>
        ${
          versions.length
            ? `<ul class="client-action-history">${versions
                .slice(0, 6)
                .map((v) => `<li>v${escapeHtml(v.version_number)} - ${escapeHtml(v.status || "")} - ${escapeHtml(v.title || "")} (${escapeHtml(formatDate(v.created_at))})</li>`)
                .join("")}</ul>`
            : '<div class="financial-empty">Sin versiones cargadas.</div>'
        }
      </div>
      <div class="client-detail-section">
        <h3>Requisitos regulados</h3>
        ${
          regulated.length
            ? `<ul class="client-action-history">${regulated
                .slice(0, 8)
                .map((r) => `<li>${escapeHtml(r.requirement_label || r.requirement_type || "requisito")}${r.admin_approval_required ? " - requiere aprobacion" : ""}</li>`)
                .join("")}</ul>`
            : '<div class="financial-empty">Sin requisitos cargados.</div>'
        }
      </div>
    `;
  }

  renderFlags() {
    if (!this.flagsEl) return;
    this.flagsEl.innerHTML = this.flags.length
      ? this.flags
          .map(
            (flag) => `
        <div class="catalog-compact-row">
          <strong>${escapeHtml(flag.key)}</strong>
          <span class="client-badge ${flag.enabled ? "good" : ""}">${flag.enabled ? "activo" : "apagado"}</span>
          <small>${escapeHtml(flag.description || flag.scope || "")}</small>
        </div>`
          )
          .join("")
      : '<div class="financial-empty">Sin flags.</div>';
  }

  renderRegulated() {
    if (!this.regulatedEl) return;
    const names = new Map(this.templates.map((t) => [String(t.id), t.name]));
    this.regulatedEl.innerHTML = this.regulated.length
      ? this.regulated
          .slice(0, 40)
          .map(
            (r) => `
        <div class="catalog-compact-row">
          <strong>${escapeHtml(names.get(String(r.service_template_id)) || r.requirement_label || "Servicio regulado")}</strong>
          <span class="client-badge ${r.admin_approval_required ? "warn" : ""}">${escapeHtml(r.requirement_type || "requisito")}</span>
          <small>${escapeHtml(r.requirement_label || "")}${r.blocks_auto_pricing ? " - bloquea precio automatico" : ""}</small>
        </div>`
          )
          .join("")
      : '<div class="financial-empty">Sin requisitos regulados.</div>';
  }

  renderDiscovery() {
    if (!this.discoveryEl) return;
    this.discoveryEl.innerHTML = this.discovery.length
      ? this.discovery
          .slice(0, 40)
          .map(
            (d) => `
        <div class="catalog-compact-row">
          <strong>${escapeHtml(d.extracted_label || d.normalized_query || d.query || "Consulta sin etiqueta")}</strong>
          <span class="client-badge">${escapeHtml(d.action || d.actor_type || "evento")}</span>
          <small>${escapeHtml(String(d.query || "").slice(0, 80))} - ${escapeHtml(formatDate(d.created_at))}</small>
        </div>`
          )
          .join("")
      : '<div class="financial-empty">Sin eventos de discovery.</div>';
  }
}

window.adminServiceCatalog = new AdminServiceCatalog();
window.addEventListener("DOMContentLoaded", () => {
  window.adminServiceCatalog.init();
  window.adminServiceCatalog.load();
});
