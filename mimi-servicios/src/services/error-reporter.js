// Observabilidad gratuita: guarda errores del navegador en Supabase (tabla client_error_logs).
// Si mas adelante se configura window.SENTRY_DSN, se puede cargar Sentry aparte.
import { getSupabaseClient } from "./supabase.js";

const seen = new Set();

function short(value, max) {
  const text = String(value ?? "");
  return text.length > max ? text.slice(0, max) : text;
}

async function report(payload) {
  try {
    const key = `${payload.message}|${payload.source}|${payload.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    const client = getSupabaseClient();
    if (!client) return;
    const { data } = await client.auth.getSession();
    const userId = data?.session?.user?.id ?? null;
    await client.from("client_error_logs").insert({
      user_id: userId,
      page: short(location.pathname + location.search, 300),
      message: short(payload.message, 500),
      stack: short(payload.stack, 2000),
      source: short(payload.source, 300),
      line: Number.isFinite(payload.line) ? payload.line : null,
      col: Number.isFinite(payload.col) ? payload.col : null,
      user_agent: short(navigator.userAgent, 300),
    });
  } catch (_err) {
    // nunca romper la app por reportar
  }
}

window.addEventListener("error", (event) => {
  report({
    message: event?.message || event?.error?.message || "error",
    stack: event?.error?.stack || "",
    source: event?.filename || "",
    line: event?.lineno,
    col: event?.colno,
  });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event?.reason;
  report({
    message: reason?.message || String(reason || "unhandled_rejection"),
    stack: reason?.stack || "",
    source: "unhandledrejection",
  });
});
