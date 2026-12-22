import supabaseAdminService from "./supabase-admin-client.js?v=2026.05.14.2";

// Mesa de clientes del panel admin: lista, metricas, filtros, paginacion, detalle y
// acciones auditadas contra las edge functions admin-list-clients / admin-client-action.
// (El archivo faltaba en el repo: la seccion "Clientes" quedaba vacia y con botones muertos.)

const CLIENT_ACTIONS = [
  { action: "add_note", label: "Agregar nota", tone: "" },
  { action: "request_verification", label: "Solicitar verificacion", tone: "" },
  { action: "approve_verification", label: "Aprobar verificacion", tone: "good" },
  { action: "reject_verification", label: "Rechazar verificacion", tone: "warn" },
  { action: "limit", label: "Limitar cuenta", tone: "warn" },
  { action: "suspend", label: "Suspender cuenta", tone: "danger" },
  { action: "temporary_block", label: "Bloqueo temporal", tone: "danger" },
  { action: "unlock", label: "Desbloquear", tone: "good" },
  { action: "reset_trust", label: "Reiniciar trust", tone: "" }
];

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

function statusLabel(status) {
  return {
    active: "Activa",
    limited: "Limitada",
    suspended: "Suspendida",
    temporarily_blocked: "Bloqueada temporal",
    blocked: "Bloqueada"
  }[String(status || "").toLowerCase()] || String(status || "Sin estado");
}

function statusTone(status) {
  const value = String(status || "").toLowerCase();
  if (["suspended", "blocked", "temporarily_blocked"].includes(value)) return "danger";
  if (value === "limited") return "warn";
  if (value === "active") return "good";
  return "";
}

function riskTone(score) {
  const parsed = Number(score);
  const n = Number.isFinite(parsed) ? parsed : 0;
  if (n >= 55) return "danger";
  if (n >= 30) return "warn";
  return "good";
}

class AdminClients {
  constructor() {
    this.list = document.getElementById("clientsReviewList");
    this.detail = document.getElementById("clientReviewDetail");
    this.refreshBtn = document.getElementById("clientRefreshBtn");
    this.search = document.getElementById("clientSearchInput");
    this.pageSizeSelect = document.getElementById("clientPageSize");
    this.prevBtn = document.getElementById("clientPrevPage");
    this.nextBtn = document.getElementById("clientNextPage");
    this.pageLabel = document.getElementById("clientPageLabel");
    this.metrics = {
      total: document.getElementById("clientMetricTotal"),
      active: document.getElementById("clientMetricActive"),
      limited: document.getElementById("clientMetricLimited"),
      highRisk: document.getElementById("clientMetricHighRisk"),
      verification: document.getElementById("clientMetricVerification")
    };
    this.clients = [];
    this.stats = {};
    this.pagination = { page: 1, pageSize: 30, total: 0, hasMore: false };
    this.activeFilter = "all";
    this.query = "";
    this.selectedId = null;
    this.loading = false;
    this.busy = false;
    this._searchTimer = null;
    this._bound = false;
  }

  async invokeAdminFunction(functionName, body = {}) {
    await supabaseAdminService.waitForActiveAdmin?.();
    const { data, error } = await supabaseAdminService.client.auth.getSession();
    if (error) throw error;
    const token = data?.session?.access_token;
    if (!token) throw new Error("AUTH_REQUIRED");

    const supabaseUrl =
      window.MIMI_ADMIN_ENV?.SUPABASE_URL ||
      window.MIMI_ENV?.SUPABASE_URL ||
      window.SUPABASE_URL ||
      "https://xrphpqmutvadjrucqicn.supabase.co";

    const response = await fetch(`${supabaseUrl}/functions/v1/${functionName}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body || {})
    });

    const text = await response.text();
    const json = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const detail = json?.details?.message || json?.message || "";
      throw new Error([json?.error || `Error ${response.status}`, detail].filter(Boolean).join(": "));
    }
    return json;
  }

  notify(message, type = "info") {
    if (typeof window.showToast === "function") {
      window.showToast(message, type);
      return;
    }
    console.log(`[admin-clients][${type}] ${message}`);
  }

  init() {
    if (this._bound) return;
    this._bound = true;

    this.refreshBtn?.addEventListener("click", () => this.load({ keepSelection: true }));
    this.prevBtn?.addEventListener("click", () => {
      if (this.pagination.page <= 1) return;
      this.pagination.page -= 1;
      this.load({ keepSelection: true });
    });
    this.nextBtn?.addEventListener("click", () => {
      if (!this.pagination.hasMore) return;
      this.pagination.page += 1;
      this.load({ keepSelection: true });
    });
    this.pageSizeSelect?.addEventListener("change", () => {
      this.pagination.pageSize = Number(this.pageSizeSelect.value) || 30;
      this.pagination.page = 1;
      this.load({ keepSelection: true });
    });
    this.search?.addEventListener("input", () => {
      window.clearTimeout(this._searchTimer);
      this._searchTimer = window.setTimeout(() => {
        this.query = this.search.value.trim();
        this.pagination.page = 1;
        this.load({ keepSelection: true });
      }, 280);
    });

    document.querySelectorAll("[data-client-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.activeFilter = btn.dataset.clientFilter || "all";
        this.pagination.page = 1;
        this.renderActiveFilter();
        this.load();
      });
    });

    this.list?.addEventListener("click", (event) => {
      const card = event.target.closest("[data-client-id]");
      if (!card) return;
      this.selectedId = card.dataset.clientId;
      this.renderList();
      this.renderDetail();
    });

    this.detail?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-client-action]");
      if (!button) return;
      this.runAction(button.dataset.clientAction, button.dataset.clientId).catch((error) => {
        console.error("[admin-clients.runAction]", error);
        this.notify(error?.message || "No se pudo ejecutar la accion.", "error");
      });
    });
  }

  renderActiveFilter() {
    document.querySelectorAll("[data-client-filter]").forEach((btn) => {
      const isActive = btn.dataset.clientFilter === this.activeFilter;
      btn.classList.toggle("is-active", isActive);
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    });
  }

  renderMetrics() {
    const stats = this.stats || {};
    if (this.metrics.total) this.metrics.total.textContent = stats.total ?? 0;
    if (this.metrics.active) this.metrics.active.textContent = stats.active ?? 0;
    if (this.metrics.limited) this.metrics.limited.textContent = stats.limited ?? 0;
    if (this.metrics.highRisk) this.metrics.highRisk.textContent = stats.high_risk ?? 0;
    if (this.metrics.verification) this.metrics.verification.textContent = stats.verification ?? 0;
  }

  renderList() {
    if (!this.list) return;
    if (!this.clients.length) {
      this.list.innerHTML = '<div class="admin-empty-state">No hay clientes para este filtro.</div>';
      return;
    }
    this.list.innerHTML = this.clients
      .map((client) => {
        const name = client.full_name || client.email || "Sin nombre";
        const initials = String(name).trim().slice(0, 2).toUpperCase();
        const isActive = String(client.user_id) === String(this.selectedId);
        const riskParsed = Number(client.latest_risk_score ?? client.risk_score ?? 0);
        const risk = Number.isFinite(riskParsed) ? riskParsed : 0;
        return `
          <button type="button" class="client-review-card ${isActive ? "is-active" : ""}" data-client-id="${escapeHtml(client.user_id)}">
            <div class="client-review-head">
              <div class="client-avatar">${escapeHtml(initials)}</div>
              <div class="client-review-main">
                <strong>${escapeHtml(name)}</strong>
                <span>${escapeHtml(client.email || "Sin email")}</span>
              </div>
            </div>
            <div class="client-badge-row">
              <span class="client-badge ${statusTone(client.account_status)}">${escapeHtml(statusLabel(client.account_status))}</span>
              <span class="client-badge ${riskTone(risk)}">Riesgo ${escapeHtml(risk)}</span>
              <span class="client-badge">${escapeHtml(client.service_requests_count ?? 0)} pedidos</span>
            </div>
          </button>
        `;
      })
      .join("");
  }

  renderPagination() {
    const totalPages = Math.max(1, Math.ceil((this.pagination.total || 0) / this.pagination.pageSize));
    if (this.pageLabel) {
      this.pageLabel.textContent = `Pagina ${this.pagination.page} de ${totalPages} - ${this.pagination.total} clientes`;
    }
    if (this.prevBtn) this.prevBtn.disabled = this.loading || this.pagination.page <= 1;
    if (this.nextBtn) this.nextBtn.disabled = this.loading || !this.pagination.hasMore;
    if (this.pageSizeSelect) this.pageSizeSelect.value = String(this.pagination.pageSize);
  }

  renderDetail() {
    if (!this.detail) return;
    const client = this.clients.find((item) => String(item.user_id) === String(this.selectedId));
    if (!client) {
      this.detail.innerHTML = '<div class="financial-empty">Selecciona un cliente para ver su detalle.</div>';
      return;
    }
    const riskParsed = Number(client.latest_risk_score ?? client.risk_score ?? 0);
    const risk = Number.isFinite(riskParsed) ? riskParsed : 0;
    const flags = Array.isArray(client.risk_flags) ? client.risk_flags : [];
    const notes = Array.isArray(client.customer_admin_notes) ? client.customer_admin_notes : [];
    const actions = Array.isArray(client.customer_account_actions) ? client.customer_account_actions : [];
    const requests = Array.isArray(client.svc_requests) ? client.svc_requests : [];

    this.detail.innerHTML = `
      <div class="client-review-head">
        <div class="client-avatar">${escapeHtml(String(client.full_name || client.email || "SN").slice(0, 2).toUpperCase())}</div>
        <div class="client-review-main">
          <strong>${escapeHtml(client.full_name || "Sin nombre")}</strong>
          <span>${escapeHtml(client.email || "Sin email")}</span>
        </div>
      </div>
      <div class="client-detail-badges">
        <span class="client-badge ${statusTone(client.account_status)}">${escapeHtml(statusLabel(client.account_status))}</span>
        <span class="client-badge ${riskTone(risk)}">Riesgo ${escapeHtml(risk)}</span>
        <span class="client-badge">Trust ${escapeHtml(client.trust_level ?? "-")}</span>
        <span class="client-badge">${escapeHtml(client.identity_verification_status || "sin verificacion")}</span>
      </div>
      <div class="client-detail-section">
        <h3>Actividad</h3>
        <div class="client-detail-grid">
          <span class="client-detail-stat">Pedidos: ${escapeHtml(client.service_requests_count ?? 0)}</span>
          <span class="client-detail-stat">Completados: ${escapeHtml(client.completed_services_count ?? 0)}</span>
          <span class="client-detail-stat">Cancelaciones: ${escapeHtml(client.cancellations_count ?? 0)}</span>
          <span class="client-detail-stat">Reputacion: ${escapeHtml(client.reputation_score ?? 0)}</span>
          <span class="client-detail-stat">Ultimo pedido: ${escapeHtml(formatDate(requests[0]?.created_at))}</span>
          <span class="client-detail-stat">Alta: ${escapeHtml(formatDate(client.created_at))}</span>
        </div>
      </div>
      <div class="client-detail-section">
        <h3>Senales de riesgo</h3>
        <div class="client-detail-badges">
          ${flags.length ? flags.map((flag) => `<span class="client-badge warn">${escapeHtml(flag)}</span>`).join("") : '<span class="client-badge good">Sin flags</span>'}
        </div>
      </div>
      <div class="client-detail-section">
        <h3>Acciones</h3>
        <div class="client-detail-actions">
          ${CLIENT_ACTIONS.map((item) => `<button type="button" class="client-action-btn" data-client-action="${escapeHtml(item.action)}" data-client-id="${escapeHtml(client.user_id)}">${escapeHtml(item.label)}</button>`).join("")}
        </div>
      </div>
      <div class="client-detail-section">
        <h3>Historial de acciones</h3>
        ${
          actions.length
            ? `<ul class="client-action-history">${actions
                .slice(0, 10)
                .map((item) => `<li><strong>${escapeHtml(item.action_type || "accion")}</strong> - ${escapeHtml(formatDate(item.created_at))} ${item.reason ? `- ${escapeHtml(String(item.reason).slice(0, 120))}` : ""}</li>`)
                .join("")}</ul>`
            : '<div class="financial-empty">Sin acciones registradas.</div>'
        }
      </div>
      <div class="client-detail-section">
        <h3>Notas internas</h3>
        ${
          notes.length
            ? `<ul class="client-action-history">${notes
                .slice(0, 8)
                .map((note) => `<li>${escapeHtml(String(note.note || "").slice(0, 160))} - ${escapeHtml(formatDate(note.created_at))}</li>`)
                .join("")}</ul>`
            : '<div class="financial-empty">Sin notas.</div>'
        }
      </div>
    `;
  }

  async runAction(action, userId) {
    if (!action || !userId || this.busy) return;
    const reason = window.prompt("Motivo / nota (queda en la auditoria):");
    if (reason === null) return;
    if (!String(reason).trim()) {
      this.notify("Necesitas escribir un motivo para registrar la accion.", "error");
      return;
    }
    this.busy = true;
    try {
      await this.invokeAdminFunction("admin-client-action", {
        action,
        user_id: userId,
        reason: String(reason).trim()
      });
      this.notify("Accion registrada.", "success");
      await this.load({ keepSelection: true });
    } finally {
      this.busy = false;
    }
  }

  async load({ keepSelection = false } = {}) {
    if (this.loading) return;
    this.loading = true;
    if (this.list && !this.clients.length) {
      this.list.innerHTML = '<div class="admin-empty-state">Cargando clientes...</div>';
    }
    try {
      const result = await this.invokeAdminFunction("admin-list-clients", {
        status: this.activeFilter,
        query: this.query,
        page: this.pagination.page,
        pageSize: this.pagination.pageSize
      });
      this.clients = Array.isArray(result?.clients) ? result.clients : [];
      this.stats = result?.stats || {};
      this.pagination = {
        page: Number(result?.pagination?.page || this.pagination.page),
        pageSize: Number(result?.pagination?.pageSize || this.pagination.pageSize),
        total: Number(result?.pagination?.total || 0),
        hasMore: Boolean(result?.pagination?.hasMore)
      };
      if (!keepSelection || !this.clients.some((item) => String(item.user_id) === String(this.selectedId))) {
        this.selectedId = this.clients[0]?.user_id || null;
      }
      this.renderMetrics();
      this.renderList();
      this.renderDetail();
    } catch (error) {
      console.error("[admin-clients.load]", error);
      if (this.list) {
        this.list.innerHTML = `
          <div class="admin-empty-state error">
            <p>No pudimos cargar los clientes.</p>
            <small>${escapeHtml(error?.message || "Error desconocido")}</small>
            <button class="btn" type="button" id="clientRetryBtn">Reintentar</button>
          </div>`;
        this.list.querySelector("#clientRetryBtn")?.addEventListener("click", () => this.load());
      }
      if (this.detail) this.detail.innerHTML = '<div class="financial-empty">El detalle queda disponible cuando la lista vuelva a cargar.</div>';
    } finally {
      this.loading = false;
      this.renderList();
      this.renderPagination();
    }
  }
}

window.adminClients = new AdminClients();
window.addEventListener("DOMContentLoaded", () => {
  window.adminClients.init();
  window.adminClients.load();
});
