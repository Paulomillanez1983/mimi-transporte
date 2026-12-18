import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

const DEFAULT_ALLOWED_ORIGINS = [
  "https://mimigo.com.ar",
  "https://www.mimigo.com.ar",
  "https://mimi-transporte.vercel.app",
];

function configuredAllowedOrigins() {
  const configured = (Deno.env.get("MIMI_CORS_ALLOW_ORIGIN") || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  return new Set([...DEFAULT_ALLOWED_ORIGINS, ...configured]);
}

function isLocalDevOrigin(origin: string) {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
  } catch {
    return false;
  }
}

function fallbackCorsHeaders() {
  return corsHeadersForOrigin("https://mimigo.com.ar");
}

function corsHeadersForOrigin(origin: string) {
  const allowOrigin = configuredAllowedOrigins().has(origin) || isLocalDevOrigin(origin)
    ? origin
    : "https://mimigo.com.ar";
  return {
  "Access-Control-Allow-Origin": allowOrigin,
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  };
}

function corsHeadersForRequest(req: Request) {
  return corsHeadersForOrigin(req.headers.get("Origin") || "");
}

function json(body: Record<string, unknown>, status = 200, corsHeaders = fallbackCorsHeaders()) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getCorrelationId(req: Request) {
  return req.headers.get("x-correlation-id") || req.headers.get("x-request-id") || crypto.randomUUID();
}

function requiredEnv() {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!supabaseUrl || !serviceRoleKey || !anonKey) throw new Error("SUPABASE_ENV_MISSING");
  return { supabaseUrl, serviceRoleKey, anonKey };
}

async function requireUser(req: Request, supabaseUrl: string, anonKey: string) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) throw new Error("AUTH_REQUIRED");

  const client = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) throw new Error("AUTH_REQUIRED");
  return data.user;
}

function cleanIds(value: unknown) {
  const source = Array.isArray(value) ? value : value ? [value] : [];
  const ids = new Set<string>();

  for (const item of source) {
    const id = String(item || "").trim();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      ids.add(id);
    }
  }

  return Array.from(ids).slice(0, 100);
}

serve(async (req) => {
  const corsHeaders = corsHeadersForRequest(req);
  const respondJson = (body: Record<string, unknown>, status = 200) => json(body, status, corsHeaders);
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return respondJson({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = requiredEnv();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const markAll = body?.mark_all === true || body?.markAll === true;
    const markRead = body?.mark_read !== false && body?.markRead !== false;
    const markDelivered = body?.mark_delivered === true || body?.markDelivered === true || markRead;
    const ids = cleanIds(body?.notification_ids ?? body?.notificationIds ?? body?.id);

    if (!markRead && !markDelivered) {
      return respondJson({ ok: false, error: "notification_action_required", correlation_id: correlationId }, 400);
    }

    if (!markAll && ids.length === 0) {
      return respondJson({ ok: false, error: "notification_id_required", correlation_id: correlationId }, 400);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const now = new Date().toISOString();
    const patch: Record<string, string> = {};

    if (markDelivered) patch.received_at = now;
    if (markRead) patch.read_at = now;

    let query = admin
      .from("svc_notifications")
      .update(patch)
      .eq("user_id", user.id);

    if (!markAll) {
      query = query.in("id", ids);
    } else if (markRead) {
      query = query.is("read_at", null);
    } else if (markDelivered) {
      query = query.is("received_at", null);
    }

    const { data, error } = await query.select("id");

    if (error) {
      console.error("[mark-notification-read.update]", error.message);
      return respondJson({ ok: false, error: "notification_read_update_failed", correlation_id: correlationId }, 500);
    }

    return respondJson({
      ok: true,
      updated_count: Array.isArray(data) ? data.length : 0,
      notification_ids: Array.isArray(data) ? data.map((row) => row.id) : [],
      received_at: markDelivered ? now : null,
      read_at: markRead ? now : null,
      correlation_id: correlationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    console.error("[mark-notification-read.unexpected]", message);
    return respondJson({
      ok: false,
      error: message === "AUTH_REQUIRED" ? "AUTH_REQUIRED" : "unexpected_error",
      correlation_id: correlationId,
    }, message === "AUTH_REQUIRED" ? 401 : 500);
  }
});
