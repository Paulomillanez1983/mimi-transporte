import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";

type SupabaseAdmin = any;

export const corsHeaders = {
  "Access-Control-Allow-Origin": Deno.env.get("MIMI_CORS_ALLOW_ORIGIN") || "https://mimigo.com.ar",
  "Vary": "Origin",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function json(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

export function getCorrelationId(req: Request) {
  return (
    req.headers.get("x-correlation-id") ||
    req.headers.get("x-request-id") ||
    crypto.randomUUID()
  );
}

export function phoneLog(event: string, metadata: Record<string, unknown> = {}) {
  console.log(JSON.stringify({
    area: "mimi_client_phone_verification",
    event,
    at: new Date().toISOString(),
    ...metadata,
  }));
}

export async function requireUser(req: Request, supabaseUrl: string, anonKey: string) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!token) throw new Error("AUTH_REQUIRED");

  const client = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data?.user) throw new Error("AUTH_REQUIRED");
  return data.user;
}

export function requiredEnv() {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!supabaseUrl || !serviceRoleKey || !anonKey) throw new Error("SUPABASE_ENV_MISSING");
  return { supabaseUrl, serviceRoleKey, anonKey };
}

export type PhoneNormalizeOptions = {
  countryCode?: unknown;
  countryIso?: unknown;
};

function normalizeDialCode(value: unknown) {
  const explicit = String(value || "").replace(/[^\d+]/g, "");
  return /^\+[1-9][0-9]{0,3}$/.test(explicit) ? explicit : "";
}

function removeArgentinaMobileMarker(value: string) {
  if (value.length !== 12) return value;
  for (const areaLength of [2, 3, 4]) {
    if (value.slice(areaLength, areaLength + 2) === "15") {
      const candidate = `${value.slice(0, areaLength)}${value.slice(areaLength + 2)}`;
      if (candidate.length === 10) return candidate;
    }
  }
  return value;
}

function normalizeArgentinaMobile(value: unknown) {
  const raw = String(value || "").trim();
  const cleaned = raw.replace(/[^\d+]/g, "");
  let digits = cleaned.replace(/\D/g, "");

  if (!digits) throw new Error("phone_invalid");

  if (cleaned.startsWith("+")) {
    if (digits.startsWith("549")) {
      digits = digits.slice(3);
    } else if (digits.startsWith("54")) {
      digits = digits.slice(2);
    } else {
      throw new Error("phone_invalid");
    }
  } else if (digits.startsWith("54") && digits.length >= 12) {
    digits = digits.slice(2);
  }

  digits = digits.replace(/^0+/, "");

  if (digits.startsWith("9") && digits.length === 11) {
    digits = digits.slice(1);
  }

  digits = removeArgentinaMobileMarker(digits);

  if (!/^[1-9][0-9]{9}$/.test(digits)) {
    throw new Error("phone_invalid");
  }

  return `+549${digits}`;
}

export function normalizeE164(value: unknown, options: PhoneNormalizeOptions = {}) {
  const countryCode = normalizeDialCode(options.countryCode);
  const countryIso = String(options.countryIso || "").trim().toUpperCase();
  const cleaned = String(value || "").replace(/[^\d+]/g, "");
  const digits = cleaned.replace(/\D/g, "");

  if (
    countryIso === "AR" ||
    countryCode === "+54" ||
    cleaned.startsWith("+54") ||
    (!cleaned.startsWith("+") && digits.startsWith("54") && digits.length >= 12)
  ) {
    return normalizeArgentinaMobile(value);
  }

  const normalized = cleaned.startsWith("+") ? cleaned : `+${cleaned}`;
  if (!/^\+[1-9][0-9]{7,14}$/.test(normalized)) throw new Error("phone_invalid");
  return normalized;
}

export function normalizeCountryCode(value: unknown, phoneNumber: string) {
  const explicit = String(value || "").replace(/[^\d+]/g, "");
  if (/^\+[1-9][0-9]{0,3}$/.test(explicit)) return explicit;
  return phoneNumber.startsWith("+1") ? "+1" : "+54";
}

export function maskPhone(phoneNumber: string) {
  const digits = phoneNumber.replace(/\D/g, "");
  if (digits.length <= 4) return "****";
  if (phoneNumber.startsWith("+549") && digits.length >= 13) {
    return `${phoneNumber.slice(0, 7)}***${digits.slice(-3)}`;
  }
  return `${phoneNumber.slice(0, 5)}***${digits.slice(-3)}`;
}

export function normalizeOtp(value: unknown) {
  const code = String(value || "").replace(/\D/g, "").slice(0, 8);
  if (!/^\d{4,8}$/.test(code)) throw new Error("otp_invalid");
  return code;
}

export async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function requestFingerprint(req: Request) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "";
  const userAgent = req.headers.get("user-agent") || "";
  const secret =
    Deno.env.get("PHONE_VERIFICATION_AUDIT_SECRET") ||
    Deno.env.get("MIMI_RISK_HASH_SALT") ||
    Deno.env.get("PAYOUT_ACCOUNT_HASH_SALT") ||
    "";
  if (!secret) throw new Error("PHONE_VERIFICATION_AUDIT_SECRET_MISSING");
  return {
    ip_hash: ip ? await sha256Hex(`${ip}:${secret}`) : null,
    user_agent_hash: userAgent ? await sha256Hex(`${userAgent}:${secret}`) : null,
  };
}

export function twilioConfig() {
  const accountSid = Deno.env.get("TWILIO_ACCOUNT_SID") || "";
  const authToken = Deno.env.get("TWILIO_AUTH_TOKEN") || "";
  const serviceSid = Deno.env.get("TWILIO_VERIFY_SERVICE_SID") || "";
  if (!accountSid || !authToken || !serviceSid) throw new Error("sms_provider_not_configured");
  return { accountSid, authToken, serviceSid };
}

export async function twilioVerifyRequest(path: string, params: Record<string, string>) {
  const { accountSid, authToken, serviceSid } = twilioConfig();
  const form = new URLSearchParams(params);
  const timeoutMs = Number(Deno.env.get("MIMI_TWILIO_VERIFY_TIMEOUT_MS") || 10000);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort("twilio_verify_timeout"), timeoutMs);
  let response: Response;

  try {
    response = await fetch(`https://verify.twilio.com/v2/Services/${serviceSid}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${accountSid}:${authToken}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal: controller.signal,
    });
  } catch (error) {
    phoneLog("twilio_verify_request_failed", {
      twilio_status: "network_error",
      twilio_code: error instanceof DOMException && error.name === "AbortError" ? "timeout" : null,
      to: params.To ? maskPhone(params.To) : null,
      channel: params.Channel || (path.includes("VerificationCheck") ? "check" : "unknown"),
    });
    throw new Error(error instanceof DOMException && error.name === "AbortError"
      ? "otp_provider_timeout"
      : "sms_provider_error:network_error");
  } finally {
    clearTimeout(timeout);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const twilioCode = String(payload?.code || "");
    phoneLog("twilio_verify_request_failed", {
      twilio_status: response.status,
      twilio_code: twilioCode || null,
      twilio_message: payload?.message ? String(payload.message).slice(0, 220) : null,
      twilio_more_info: payload?.more_info || null,
      to: params.To ? maskPhone(params.To) : null,
      channel: params.Channel || (path.includes("VerificationCheck") ? "check" : "unknown"),
    });
    if (twilioCode === "21608") throw new Error("sms_recipient_unverified");
    if (twilioCode === "60223") {
      const channel = String(params.Channel || "").toLowerCase();
      throw new Error(channel === "whatsapp" ? "whatsapp_channel_disabled" : "sms_channel_disabled");
    }
    if (response.status === 429) throw new Error("otp_rate_limited");
    if (twilioCode === "60200" || twilioCode === "60203") throw new Error("phone_invalid");
    throw new Error(`sms_provider_error:${twilioCode || "twilio_rejected"}`);
  }
  return payload as Record<string, unknown>;
}

export type TwilioOtpSendResult = {
  verification: Record<string, unknown>;
  channel: "whatsapp" | "sms";
  fallback: boolean;
  primary_error: string | null;
};

export function whatsappFirstEnabled() {
  const value = Deno.env.get("MIMI_OTP_WHATSAPP_ENABLED") ?? Deno.env.get("ENABLE_WHATSAPP_OTP") ?? "true";
  return String(value).toLowerCase() !== "false";
}

export function smsFallbackEnabled() {
  const value = Deno.env.get("MIMI_OTP_SMS_FALLBACK") ?? Deno.env.get("ENABLE_SMS_FALLBACK") ?? "true";
  return String(value).toLowerCase() !== "false";
}

function canFallbackToSms(errorCode: string) {
  if (errorCode === "phone_invalid" || errorCode === "otp_rate_limited") return false;
  return (
    errorCode === "whatsapp_channel_disabled" ||
    errorCode === "sms_channel_disabled" ||
    errorCode === "otp_provider_timeout" ||
    errorCode === "sms_recipient_unverified" ||
    errorCode.startsWith("sms_provider_error")
  );
}

export type WhatsAppChannelHealth =
  | "active"
  | "provisioning"
  | "disabled"
  | "not_approved"
  | "review_pending"
  | "unknown_error";

export function getWhatsAppChannelHealth(error?: unknown): WhatsAppChannelHealth {
  const value = String(
    error instanceof Error ? error.message : error || "",
  ).toLowerCase();

  if (!whatsappFirstEnabled()) return "disabled";
  if (value.includes("whatsapp_channel_disabled") || value.includes("60223") || value.includes("60205")) {
    return "not_approved";
  }
  if (value.includes("provision") || value.includes("503") || value.includes("timeout")) {
    return "provisioning";
  }
  if (value.includes("review")) return "review_pending";
  if (value.includes("disabled")) return "disabled";
  return value ? "unknown_error" : "active";
}

export async function sendTwilioOtpWhatsappFirst(phoneNumber: string): Promise<TwilioOtpSendResult> {
  if (whatsappFirstEnabled()) {
    try {
      const verification = await twilioVerifyRequest("/Verifications", {
        To: phoneNumber,
        Channel: "whatsapp",
        Locale: "es",
      });
      return { verification, channel: "whatsapp", fallback: false, primary_error: null };
    } catch (whatsappError) {
      const primaryError = whatsappError instanceof Error ? whatsappError.message : "whatsapp_provider_error";
      phoneLog("twilio_verify_whatsapp_failed_fallback_sms", {
        to: maskPhone(phoneNumber),
        primary_error: primaryError,
        fallback_enabled: smsFallbackEnabled() && canFallbackToSms(primaryError),
      });
      if (!smsFallbackEnabled() || !canFallbackToSms(primaryError)) throw whatsappError;

      const verification = await twilioVerifyRequest("/Verifications", {
        To: phoneNumber,
        Channel: "sms",
        Locale: "es",
      });
      return { verification, channel: "sms", fallback: true, primary_error: primaryError };
    }
  }

  const verification = await twilioVerifyRequest("/Verifications", {
    To: phoneNumber,
    Channel: "sms",
    Locale: "es",
  });
  return { verification, channel: "sms", fallback: false, primary_error: null };
}

export async function auditPhoneEvent(
  admin: SupabaseAdmin,
  input: {
    userId: string;
    eventType: string;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
    req?: Request;
  },
) {
  const { error } = await admin.from("audit_logs").insert({
    user_id: input.userId,
    actor_type: "user",
    event_type: input.eventType,
    entity_type: "svc_client_phone",
    entity_id: input.entityId || input.userId,
    metadata: input.metadata || {},
    ip_address: input.req?.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
    user_agent: input.req?.headers.get("user-agent") || null,
  });
  if (error) {
    phoneLog("phone_audit_log_failed", {
      event_type: input.eventType,
      entity_id: input.entityId || input.userId,
      error: error.message,
    });
  }
}
