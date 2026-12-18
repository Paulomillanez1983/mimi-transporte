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
import { cleanText, normalizeRole, upsertRegisteredDevice } from "../_shared/auth-device.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = requiredEnv();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const deviceId = cleanText(body.device_id || body.deviceId, 180);
    if (deviceId.length < 12) return json({ ok: false, code: "device_id_invalid", error: "device_id_invalid", correlation_id: correlationId }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const role = normalizeRole(body.role || body.actor_role);
    const result = await upsertRegisteredDevice(admin, {
      userId: user.id,
      role,
      deviceId,
      deviceLabel: body.device_label || body.deviceLabel,
      platform: body.platform,
      appVersion: body.app_version || body.appVersion,
      pushToken: body.push_token || body.pushToken,
      notificationsEnabled: body.notifications_enabled ?? body.notificationsEnabled,
      req,
    });

    phoneLog("auth_device_registered", {
      correlation_id: correlationId,
      user_id: user.id,
      actor_role: role,
      device_id: deviceId,
      push_enabled: result.trust?.push_enabled === true,
      trust_level: result.trust?.risk_level ?? "new",
    });

    return json({
      ok: true,
      device: result.device,
      trust: result.trust,
      trust_level: result.trust?.risk_level ?? "new",
      push_enabled: result.trust?.push_enabled === true,
      correlation_id: correlationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    phoneLog("auth_register_device_failed", { correlation_id: correlationId, error: message });
    return json({ ok: false, code: message, error: message, correlation_id: correlationId }, message === "AUTH_REQUIRED" ? 401 : 400);
  }
});
