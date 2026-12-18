import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  corsHeaders,
  getCorrelationId,
  json,
  requiredEnv,
  requireUser,
  phoneLog,
} from "../_shared/client-phone.ts";
import {
  createEmailChallenge,
  createPushChallenge,
  fallbackList,
  hasPushDevice,
  resolveSecurityContext,
  securityFlagsFromEnv,
} from "../_shared/auth-device.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = requiredEnv();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const admin = createClient(supabaseUrl, serviceRoleKey);
    const security = await resolveSecurityContext(admin, req, body, user);
    const flags = securityFlagsFromEnv();

    if (flags.ENABLE_DEVICE_TRUST && security.risk.trusted_device && security.risk.risk_level !== "high") {
      return json({
        ok: true,
        status: "allowed",
        channel: null,
        challenge_id: null,
        expires_at: null,
        message: "trusted_device",
        trusted_until: security.risk.trusted_until,
        correlation_id: correlationId,
      });
    }

    if (security.risk.requires_otp !== true && security.risk.risk_level === "low" && !flags.ENABLE_STRICT_RISK_MODE) {
      return json({
        ok: true,
        status: "allowed",
        channel: null,
        challenge_id: null,
        expires_at: null,
        message: "session_low_risk",
        correlation_id: correlationId,
      });
    }

    const pushDevice = flags.ENABLE_PUSH_APPROVAL ? await hasPushDevice(admin, user.id) : null;
    if (pushDevice) {
      const challenge = await createPushChallenge(admin, {
        userId: user.id,
        role: security.role,
        deviceId: security.device.deviceId || null,
        purpose: security.purpose,
        riskScore: security.risk.risk_score,
        req,
        metadata: {
          current_device_id: security.device.deviceId || null,
          target_push_device_id: pushDevice.device_id,
          risk_level: security.risk.risk_level,
          reasons: security.risk.reasons,
        },
      });

      phoneLog("auth_verification_push_started", {
        correlation_id: correlationId,
        user_id: user.id,
        actor_role: security.role,
        purpose: security.purpose,
        challenge_id: challenge.id,
      });

      return json({
        ok: true,
        status: "challenge_required",
        channel: "push",
        challenge_id: challenge.id,
        expires_at: challenge.expires_at,
        message: "push_challenge_sent",
        correlation_id: correlationId,
      });
    }

    let fallbacks = fallbackList({ email: security.email, phone: security.phone });
    if (fallbacks.includes("email") && security.email) {
      try {
        const challenge = await createEmailChallenge(admin, {
          userId: user.id,
          role: security.role,
          deviceId: security.device.deviceId || null,
          purpose: security.purpose,
          email: security.email,
          riskScore: security.risk.risk_score,
          req,
          metadata: {
            current_device_id: security.device.deviceId || null,
            risk_level: security.risk.risk_level,
            reasons: security.risk.reasons,
            fallback_from: pushDevice ? "push_failed" : "push_unavailable",
          },
        });

        return json({
          ok: true,
          status: "challenge_required",
          channel: "email",
          challenge_id: challenge.id,
          expires_at: challenge.expires_at,
          fallback: true,
          message: "email_challenge_sent",
          correlation_id: correlationId,
        });
      } catch (emailError) {
        fallbacks = fallbacks.filter((channel) => channel !== "email");
        phoneLog("auth_email_challenge_failed", {
          correlation_id: correlationId,
          user_id: user.id,
          actor_role: security.role,
          purpose: security.purpose,
          error: emailError instanceof Error ? emailError.message : "email_failed",
        });
      }
    }

    return json({
      ok: true,
      status: "fallback_required",
      channel: fallbacks[0] || null,
      challenge_id: null,
      expires_at: null,
      reason: "push_unavailable",
      fallbacks,
      message: fallbacks.includes("email")
        ? "push_unavailable_email_available"
        : fallbacks.includes("whatsapp")
          ? "push_unavailable_whatsapp_available"
          : "verification_unavailable",
      correlation_id: correlationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    phoneLog("auth_start_verification_failed", { correlation_id: correlationId, error: message });
    const status = message === "AUTH_REQUIRED" ? 401 : message === "provider_profile_not_found" ? 404 : 400;
    return json({ ok: false, status: "failed", code: message, error: message, message, correlation_id: correlationId }, status);
  }
});
