import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import { createUserNotificationWithPush } from "./push-notifications.ts";

export const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function assertUuid(value: unknown) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(String(value || ""));
}

export function getCorrelationId(req: Request) {
  return (
    req.headers.get("x-correlation-id") ||
    req.headers.get("x-request-id") ||
    crypto.randomUUID()
  );
}

export function lifecycleLog(event: string, metadata: Record<string, unknown> = {}) {
  console.log(JSON.stringify({
    area: "mimi_services_lifecycle",
    event,
    at: new Date().toISOString(),
    ...metadata,
  }));
}

export function sanitizeLifecycleRequest<T extends Record<string, unknown> | null | undefined>(request: T) {
  if (!request) return request;

  const sanitized = { ...request };
  delete sanitized.service_pin_hash;
  delete sanitized.service_pin_ciphertext;
  delete sanitized.service_pin_attempts;
  delete sanitized.service_pin_locked_until;

  return sanitized;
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

function env() {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";

  if (!supabaseUrl || !serviceRoleKey || !anonKey) {
    throw new Error("SUPABASE_ENV_MISSING");
  }

  return { supabaseUrl, serviceRoleKey, anonKey };
}

async function providerForUser(admin: ReturnType<typeof createClient>, userId: string) {
  const { data, error } = await admin
    .from("svc_providers")
    .select("id,user_id,approved,blocked,status")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error("provider_not_found");
  if (data.approved !== true || data.blocked === true) throw new Error("provider_not_allowed");

  return data;
}

async function requestForProvider(admin: ReturnType<typeof createClient>, requestId: string, providerId: string) {
  const { data, error } = await admin
    .from("svc_requests")
    .select("*")
    .eq("id", requestId)
    .maybeSingle();

  if (error) throw error;
  if (!data) throw new Error("request_not_found");
  if (data.accepted_provider_id !== providerId) throw new Error("request_forbidden");

  return data;
}

function statusCodeForError(error: unknown) {
  const message = messageForError(error);
  if (message === "AUTH_REQUIRED") return 401;
  if (message === "request_forbidden" || message === "provider_not_allowed") return 403;
  if (message === "payment_not_approved") return 402;
  if (message.endsWith("_invalid")) return 400;
  if (message.endsWith("_not_found")) return 404;
  if (message === "invalid_request_status") return 409;
  return 400;
}

function messageForError(error: unknown) {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (message) return String(message);
  }
  const fallback = String(error || "").trim();
  return fallback && fallback !== "[object Object]" ? fallback : "unexpected_error";
}

function detailsForError(error: unknown) {
  if (typeof error === "object" && error !== null && "details" in error) {
    return (error as { details?: unknown }).details;
  }
  return null;
}

function requestRequiresPayment(request: Record<string, unknown>) {
  const total = Number(request.total_price_snapshot ?? 0);
  if (!Number.isFinite(total) || total <= 0) return false;
  const metadata = request.metadata_json && typeof request.metadata_json === "object"
    ? request.metadata_json as Record<string, unknown>
    : {};
  const details = metadata.service_details && typeof metadata.service_details === "object"
    ? metadata.service_details as Record<string, unknown>
    : {};
  const model = String(details.pricing_model ?? "").trim().toUpperCase();
  return model !== "QUOTE";
}

export async function assertRequestPaymentApproved(
  _admin: ReturnType<typeof createClient>,
  _request: Record<string, unknown>,
) {
  // Modelo postpago vigente (40% sobre la tarifa del prestador):
  // el cliente paga al prestador y la comision se registra como deuda del prestador al
  // completar el trabajo (ver handleProviderComplete). Avanzar el servicio ya no exige
  // un pago previo en la plataforma.
  return { required: false, approved: true, payment: null };
}

type TransitionConfig = {
  functionName: string;
  allowedStatuses: string[];
  targetStatus: string;
  timestampColumn: "en_route_at" | "arrived_at" | "started_at";
  providerStatus: string;
  notificationType: string;
  notificationTitle: string;
  notificationBody: string;
};

export async function handleProviderTransition(req: Request, config: TransitionConfig) {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = env();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const requestId = String(body.request_id || body.requestId || "").trim();
    if (!assertUuid(requestId)) return json({ ok: false, error: "request_id_invalid" }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const provider = await providerForUser(admin, user.id);
    const request = await requestForProvider(admin, requestId, provider.id);

    if (request.status === config.targetStatus) {
      const sanitizedRequest = sanitizeLifecycleRequest(request);
      return json({ ok: true, already_processed: true, request: sanitizedRequest, service: sanitizedRequest, correlation_id: correlationId });
    }

    if (!config.allowedStatuses.includes(String(request.status))) {
      lifecycleLog("transition_rejected", {
        correlation_id: correlationId,
        function_name: config.functionName,
        request_id: requestId,
        provider_id: provider.id,
        current_status: request.status,
        target_status: config.targetStatus,
        reason: "invalid_request_status",
      });

      return json({
        ok: false,
        error: "invalid_request_status",
        status: request.status,
        expected: config.allowedStatuses,
        correlation_id: correlationId,
      }, 409);
    }

    await assertRequestPaymentApproved(admin, request);

    const now = new Date().toISOString();
    const patch: Record<string, unknown> = {
      status: config.targetStatus,
      updated_at: now,
      [config.timestampColumn]: now,
    };

    const { data: updatedRequest, error: updateError } = await admin
      .from("svc_requests")
      .update(patch)
      .eq("id", requestId)
      .eq("accepted_provider_id", provider.id)
      .select("*")
      .single();

    if (updateError) throw updateError;

    await admin
      .from("svc_providers")
      .update({ status: config.providerStatus, last_seen_at: now })
      .eq("id", provider.id);

    await createUserNotificationWithPush(admin, {
      userId: request.client_user_id,
      type: config.notificationType,
      title: config.notificationTitle,
      body: config.notificationBody,
      fallbackTag: `svc-request-${requestId}-${config.targetStatus}`,
      data: {
        request_id: requestId,
        status: config.targetStatus,
        url: "/mimi-servicios/cliente.html",
      },
    });

    lifecycleLog("transition_applied", {
      correlation_id: correlationId,
      function_name: config.functionName,
      request_id: requestId,
      provider_id: provider.id,
      from_status: request.status,
      to_status: config.targetStatus,
    });

    const sanitizedRequest = sanitizeLifecycleRequest(updatedRequest);
    return json({ ok: true, request: sanitizedRequest, service: sanitizedRequest, correlation_id: correlationId });
  } catch (error) {
    console.error(`${config.functionName} error:`, { correlation_id: correlationId, error });
    return json(
      { ok: false, error: messageForError(error), details: detailsForError(error), correlation_id: correlationId },
      statusCodeForError(error),
    );
  }
}

export async function handleProviderComplete(req: Request) {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = env();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const requestId = String(body.request_id || body.requestId || "").trim();
    if (!assertUuid(requestId)) return json({ ok: false, error: "request_id_invalid" }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const provider = await providerForUser(admin, user.id);
    const request = await requestForProvider(admin, requestId, provider.id);

    if (request.status === "COMPLETED") {
      const sanitizedRequest = sanitizeLifecycleRequest(request);
      return json({ ok: true, already_processed: true, request: sanitizedRequest, service: sanitizedRequest, correlation_id: correlationId });
    }

    if (request.status !== "IN_PROGRESS") {
      lifecycleLog("transition_rejected", {
        correlation_id: correlationId,
        function_name: "svc-complete-service",
        request_id: requestId,
        provider_id: provider.id,
        current_status: request.status,
        target_status: "COMPLETED",
        reason: "invalid_request_status",
      });

      return json({
        ok: false,
        error: "invalid_request_status",
        status: request.status,
        expected: ["IN_PROGRESS"],
        correlation_id: correlationId,
      }, 409);
    }

    await assertRequestPaymentApproved(admin, request);

    const { data: result, error: rpcError } = await admin.rpc("svc_complete_service_atomic", {
      p_request_id: requestId,
      p_provider_user_id: user.id,
    });

    if (rpcError) throw rpcError;

    // Postpago: si el cliente no pago por la plataforma, la comision (40% de la tarifa
    // del prestador) queda como deuda del prestador. Tolerancia: 2 trabajos impagos.
    const commissionAmount = Number(request.platform_fee_snapshot ?? 0);
    if (commissionAmount > 0) {
      const { data: approvedPayment } = await admin
        .from("payments")
        .select("id")
        .eq("context_type", "SERVICE_REQUEST")
        .eq("context_id", requestId)
        .in("status", ["APPROVED", "CAPTURED", "SETTLED"])
        .limit(1)
        .maybeSingle();
      if (!approvedPayment) {
        const { error: debtError } = await admin.rpc("svc_provider_add_commission_debt", {
          p_provider_id: provider.id,
          p_amount: commissionAmount,
        });
        if (debtError) console.error("commission debt error:", debtError);
        else await sendCommissionDebtEmail(admin, provider, commissionAmount);
      }
    }

    const now = new Date().toISOString();
    await admin
      .from("svc_assignments")
      .update({ status: "COMPLETED", completed_at: now, updated_at: now })
      .eq("request_id", requestId)
      .eq("provider_id", provider.id)
      .eq("status", "ACTIVE");

    await admin
      .from("svc_providers")
      .update({ status: "ONLINE_IDLE", last_seen_at: now })
      .eq("id", provider.id);

    const { data: updatedRequest, error: requestError } = await admin
      .from("svc_requests")
      .select("*")
      .eq("id", requestId)
      .single();

    if (requestError) throw requestError;

    await createUserNotificationWithPush(admin, {
      userId: request.client_user_id,
      type: "REQUEST_COMPLETED",
      title: "Servicio completado",
      body: "El prestador marcó el servicio como completado.",
      fallbackTag: `svc-request-${requestId}-COMPLETED`,
      data: {
        request_id: requestId,
        status: "COMPLETED",
        url: "/mimi-servicios/cliente.html",
      },
    });

    lifecycleLog("transition_applied", {
      correlation_id: correlationId,
      function_name: "svc-complete-service",
      request_id: requestId,
      provider_id: provider.id,
      from_status: request.status,
      to_status: "COMPLETED",
    });

    const sanitizedRequest = sanitizeLifecycleRequest(updatedRequest);
    return json({ ok: true, result, request: sanitizedRequest, service: sanitizedRequest, correlation_id: correlationId });
  } catch (error) {
    console.error("svc-complete-service error:", { correlation_id: correlationId, error });
    return json(
      { ok: false, error: messageForError(error), details: detailsForError(error), correlation_id: correlationId },
      statusCodeForError(error),
    );
  }
}


// Aviso por email (Resend) cuando se registra deuda de comision.
async function sendCommissionDebtEmail(admin: any, provider: any, commissionAmount: number) {
  try {
    const apiKey = Deno.env.get("RESEND_API_KEY");
    if (!apiKey) return;
    const userId = provider?.user_id;
    if (!userId) return;
    const { data: userRes } = await admin.auth.admin.getUserById(userId);
    const to = userRes?.user?.email;
    if (!to) return;
    const from = Deno.env.get("LEGAL_EMAIL_FROM") ?? "MIMIGO <no-reply@mimigo.com.ar>";
    const money = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 }).format(Number(commissionAmount || 0));
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [to],
        subject: "Tenes una comision pendiente en MIMIGO",
        html: `<p>Hola,</p><p>Se registro una comision de <strong>$${money}</strong> por el trabajo que completaste.</p><p>Para seguir recibiendo solicitudes, pagala desde tu panel: <a href="https://mimigo.com.ar/prestador">mimigo.com.ar/prestador</a> - boton "Pagar comision".</p><p>Tenes tolerancia de 2 trabajos impagos: si llegas a 2, no vas a recibir nuevas solicitudes hasta pagar.</p>`,
      }),
    });
  } catch (emailErr) {
    console.error("commission email error:", emailErr);
  }
}
