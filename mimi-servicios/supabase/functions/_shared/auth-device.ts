import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  auditPhoneEvent,
  requestFingerprint,
  sha256Hex,
} from "./client-phone.ts";
import {
  actorRoleFromBody,
  deviceContextFromBody,
  evaluateAuthRisk,
  purposeFromBody,
  resolveActorContext,
} from "./auth-otp.ts";
import { createUserNotificationWithPush } from "./push-notifications.ts";

export type SupabaseAdmin = any;

export type SecurityFlags = {
  ENABLE_DEVICE_TRUST: boolean;
  ENABLE_PUSH_APPROVAL: boolean;
  ENABLE_EMAIL_FALLBACK: boolean;
  ENABLE_WHATSAPP_FALLBACK: boolean;
  ENABLE_SMS_FALLBACK: boolean;
  ENABLE_STRICT_RISK_MODE: boolean;
  ENABLE_SECURITY_ANALYTICS: boolean;
};

export function securityFlagsFromEnv(): SecurityFlags {
  const defaults: SecurityFlags = {
    ENABLE_DEVICE_TRUST: true,
    ENABLE_PUSH_APPROVAL: true,
    ENABLE_EMAIL_FALLBACK: Boolean(Deno.env.get("RESEND_API_KEY")),
    ENABLE_WHATSAPP_FALLBACK: true,
    ENABLE_SMS_FALLBACK: false,
    ENABLE_STRICT_RISK_MODE: false,
    ENABLE_SECURITY_ANALYTICS: true,
  };
  const raw = Deno.env.get("MIMI_SECURITY_FLAGS_JSON");
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<keyof SecurityFlags, unknown>>;
    return Object.fromEntries(
      Object.entries(defaults).map(([key, value]) => [
        key,
        typeof parsed[key as keyof SecurityFlags] === "boolean"
          ? parsed[key as keyof SecurityFlags]
          : value,
      ]),
    ) as SecurityFlags;
  } catch {
    return defaults;
  }
}

export function cleanText(value: unknown, max = 180) {
  return String(value ?? "").trim().slice(0, max);
}

export function normalizeRole(value: unknown) {
  const role = String(value || "").toLowerCase();
  if (role === "provider" || role === "admin") return role;
  return "client";
}

export function normalizePurpose(value: unknown) {
  const raw = String(value || "").toLowerCase();
  if (raw === "login") return "login";
  if (raw === "sensitive_action") return "sensitive_action";
  if (raw === "email_change") return "email_change";
  if (raw === "provider_profile_change") return "provider_profile_change";
  if (raw === "payment_method_change" || raw === "payment_change") return "payment_change";
  if (raw === "app_update_security") return "app_update_security";
  if (raw === "account_recovery" || raw === "recovery") return "account_recovery";
  if (raw === "phone_change") return "phone_change";
  return purposeFromBody({ purpose: raw || "login_new_device" });
}

export async function hashOptional(value: unknown) {
  const text = String(value || "").trim();
  if (!text) return null;
  return await sha256Hex(text);
}

async function findLatestActivePushToken(
  admin: SupabaseAdmin,
  userId: string,
  role: string,
) {
  const roleAliases = Array.from(new Set([
    role,
    role === "client" ? "cliente" : role,
    role === "provider" ? "prestador" : role,
  ])).filter(Boolean);

  const { data } = await admin
    .from("push_tokens")
    .select("token")
    .eq("user_id", userId)
    .eq("active", true)
    .in("rol", roleAliases)
    .not("token", "is", null)
    .neq("token", "[object Object]")
    .order("last_seen_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  const roleToken = cleanText(data?.token, 4096);
  if (roleToken) return roleToken;

  const { data: fallbackData } = await admin
    .from("push_tokens")
    .select("token")
    .eq("user_id", userId)
    .eq("active", true)
    .not("token", "is", null)
    .neq("token", "[object Object]")
    .order("last_seen_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return cleanText(fallbackData?.token, 4096) || null;
}

export async function updateDeviceLastSeen(
  admin: SupabaseAdmin,
  userId: string,
  role: string,
  deviceId: string,
  extra: { lastIpHash?: string | null; userAgentHash?: string | null } = {},
) {
  const update: Record<string, unknown> = {
    last_seen_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (extra.lastIpHash) update.last_ip_hash = extra.lastIpHash;
  if (extra.userAgentHash) update.fingerprint_hash = extra.userAgentHash;
  await admin
    .from("auth_device_trust")
    .update(update)
    .eq("user_id", userId)
    .eq("actor_role", role)
    .eq("device_id", deviceId);
}

export async function markDeviceTrusted(
  admin: SupabaseAdmin,
  userId: string,
  role: string,
  deviceId: string,
  reason = "challenge_approved",
) {
  const now = new Date().toISOString();
  const trustedUntil = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000).toISOString();
  await admin
    .from("auth_device_trust")
    .update({
      trusted: true,
      trusted_at: now,
      trusted_until: trustedUntil,
      risk_level: "trusted",
      trust_reason: reason,
      last_seen_at: now,
      updated_at: now,
    })
    .eq("user_id", userId)
    .eq("actor_role", role)
    .eq("device_id", deviceId);
  return trustedUntil;
}

export async function revokeDevice(
  admin: SupabaseAdmin,
  userId: string,
  role: string,
  deviceId: string,
) {
  const now = new Date().toISOString();
  await admin
    .from("auth_device_trust")
    .update({
      trusted: false,
      risk_level: "blocked",
      revoked_at: now,
      updated_at: now,
    })
    .eq("user_id", userId)
    .eq("actor_role", role)
    .eq("device_id", deviceId);
}

export async function enforceChallengeRateLimit(
  admin: SupabaseAdmin,
  input: { userId: string; deviceId?: string | null; ipHash?: string | null; channel?: string | null },
) {
  const now = Date.now();
  const since10m = new Date(now - 10 * 60_000).toISOString();
  const since24h = new Date(now - 24 * 60 * 60_000).toISOString();
  const [{ count: user10m }, { count: user24h }, { count: device10m }, { count: ip10m }] = await Promise.all([
    admin.from("auth_verification_challenges").select("id", { count: "exact", head: true }).eq("user_id", input.userId).gte("created_at", since10m),
    admin.from("auth_verification_challenges").select("id", { count: "exact", head: true }).eq("user_id", input.userId).gte("created_at", since24h),
    input.deviceId
      ? admin.from("auth_verification_challenges").select("id", { count: "exact", head: true }).eq("device_id", input.deviceId).gte("created_at", since10m)
      : Promise.resolve({ count: 0 }),
    input.ipHash
      ? admin.from("auth_verification_challenges").select("id", { count: "exact", head: true }).eq("ip_hash", input.ipHash).gte("created_at", since10m)
      : Promise.resolve({ count: 0 }),
  ]);
  const tenMinuteLimit = input.channel === "whatsapp" || input.channel === "sms" ? 3 : 5;
  if (Number(user10m || 0) >= tenMinuteLimit) return { ok: false, error: "challenge_rate_limited", retry_after_seconds: 300 };
  if (Number(user24h || 0) >= 15) return { ok: false, error: "challenge_day_limited", retry_after_seconds: 3600 };
  if (Number(device10m || 0) >= 5) return { ok: false, error: "challenge_device_limited", retry_after_seconds: 300 };
  if (Number(ip10m || 0) >= 20) return { ok: false, error: "challenge_ip_limited", retry_after_seconds: 300 };
  return { ok: true };
}

export async function getDeviceRegistration(
  admin: SupabaseAdmin,
  userId: string,
  deviceId: string,
) {
  if (!deviceId) return null;
  const { data } = await admin
    .from("svc_user_devices")
    .select("id,device_id,push_token,platform,notifications_enabled,active,last_seen_at")
    .eq("user_id", userId)
    .eq("device_id", deviceId)
    .maybeSingle();
  return data ?? null;
}

export async function upsertRegisteredDevice(
  admin: SupabaseAdmin,
  input: {
    userId: string;
    role: string;
    deviceId: string;
    deviceLabel?: string | null;
    platform?: string | null;
    pushToken?: string | null;
    notificationsEnabled?: boolean;
    req: Request;
    appVersion?: string | null;
    trustLevel?: string;
  },
) {
  const now = new Date().toISOString();
  const fingerprint = await requestFingerprint(input.req);
  const existingDevice = await getDeviceRegistration(admin, input.userId, input.deviceId);
  const incomingPushToken = cleanText(input.pushToken, 4096) || null;
  const preservedPushToken = cleanText(existingDevice?.push_token, 4096) || null;
  const fallbackPushToken = incomingPushToken || preservedPushToken
    ? null
    : await findLatestActivePushToken(admin, input.userId, input.role);
  const pushToken = incomingPushToken || preservedPushToken || fallbackPushToken || null;
  const pushEnabled = incomingPushToken
    ? input.notificationsEnabled !== false
    : Boolean(pushToken && (fallbackPushToken || existingDevice?.notifications_enabled === true));
  const pushTokenHash = pushToken ? await sha256Hex(pushToken) : null;
  const platform = cleanText(input.platform, 80) || "web";
  const deviceLabel = cleanText(input.deviceLabel, 120) || null;

  const { data: device, error: deviceError } = await admin
    .from("svc_user_devices")
    .upsert({
      user_id: input.userId,
      device_id: input.deviceId,
      push_token: pushToken,
      platform,
      notifications_enabled: pushEnabled,
      active: true,
      last_seen_at: now,
    }, { onConflict: "user_id,device_id", ignoreDuplicates: false })
    .select("id,user_id,device_id,platform,notifications_enabled,active,last_seen_at")
    .single();
  if (deviceError) throw deviceError;

  if (pushToken) {
    await admin
      .from("push_tokens")
      .upsert({
        user_id: input.userId,
        token: pushToken,
        platform,
        active: true,
        rol: input.role,
        last_seen_at: now,
      }, { onConflict: "token", ignoreDuplicates: false });
  }

  const { data: trust, error: trustError } = await admin
    .from("auth_device_trust")
    .upsert({
      user_id: input.userId,
      actor_role: input.role,
      device_id: input.deviceId,
      fingerprint_hash: fingerprint.user_agent_hash || input.deviceId,
      device_label: deviceLabel,
      platform,
      app_version: cleanText(input.appVersion, 80) || null,
      push_enabled: pushEnabled,
      push_token_hash: pushTokenHash,
      last_ip_hash: fingerprint.ip_hash,
      last_seen_at: now,
      risk_level: input.trustLevel || "new",
      metadata_json: {
        notification_permission: pushEnabled ? "granted" : "unavailable",
        source: "auth_register_device",
      },
    }, { onConflict: "user_id,actor_role,device_id", ignoreDuplicates: false })
    .select("id,device_id,actor_role,trusted,trusted_until,risk_level,push_enabled,last_seen_at")
    .single();
  if (trustError) throw trustError;

  return { device, trust, pushTokenHash, fingerprint };
}

export async function createPushChallenge(
  admin: SupabaseAdmin,
  input: {
    userId: string;
    role: string;
    deviceId: string | null;
    purpose: string;
    riskScore?: number;
    req: Request;
    metadata?: Record<string, unknown>;
  },
) {
  const fingerprint = await requestFingerprint(input.req);
  const rate = await enforceChallengeRateLimit(admin, {
    userId: input.userId,
    deviceId: input.deviceId,
    ipHash: fingerprint.ip_hash,
    channel: "push",
  });
  if (!rate.ok) throw new Error(rate.error);
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const { data: challenge, error } = await admin
    .from("auth_verification_challenges")
    .insert({
      user_id: input.userId,
      actor_role: input.role,
      device_id: input.deviceId,
      channel: "push",
      purpose: input.purpose,
      status: "pending",
      risk_score: Number(input.riskScore || 0),
      expires_at: expiresAt,
      ip_hash: fingerprint.ip_hash,
      user_agent_hash: fingerprint.user_agent_hash,
      metadata_json: input.metadata || {},
    })
    .select("id,user_id,actor_role,device_id,channel,purpose,status,expires_at")
    .single();
  if (error) throw error;

  await createUserNotificationWithPush(admin, {
    userId: input.userId,
    type: "AUTH_CHALLENGE",
    title: "MIMIGO",
    body: "¿Sos vos intentando ingresar?",
    fallbackTag: `auth-challenge-${challenge.id}`,
    data: {
      challenge_id: challenge.id,
      action: "auth_challenge",
      role: input.role,
      purpose: input.purpose,
      url: input.role === "provider" ? "/prestador" : "/servicios",
    },
  });

  await auditPhoneEvent(admin, {
    userId: input.userId,
    eventType: "auth_push_challenge_created",
    entityId: challenge.id,
    req: input.req,
    metadata: {
      actor_role: input.role,
      purpose: input.purpose,
      channel: "push",
      device_id: input.deviceId,
      status: "pending",
    },
  });

  return challenge;
}

export async function sendVerificationEmail(input: {
  to: string;
  role: string;
  challengeId: string;
  purpose: string;
  expiresAt: string;
}) {
  const apiKey = Deno.env.get("RESEND_API_KEY");
  if (!apiKey) throw new Error("email_provider_not_configured");
  const from = Deno.env.get("LEGAL_EMAIL_FROM") || Deno.env.get("MIMI_EMAIL_FROM") || "MIMIGO <no-reply@mimigo.com.ar>";
  const basePath = input.role === "provider" ? "/prestador" : "/servicios";
  const approveUrl = new URL(basePath, "https://mimigo.com.ar");
  approveUrl.searchParams.set("auth_challenge", input.challengeId);
  approveUrl.searchParams.set("auth_action", "approve");
  const rejectUrl = new URL(basePath, "https://mimigo.com.ar");
  rejectUrl.searchParams.set("auth_challenge", input.challengeId);
  rejectUrl.searchParams.set("auth_action", "reject");
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from,
      to: input.to,
      subject: "Confirma que sos vos en MIMIGO",
      html: `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;color:#111827">
          <h1 style="font-size:22px">Confirma que sos vos</h1>
          <p>Recibimos una solicitud de verificacion para MIMIGO.</p>
          <p>Si fuiste vos, aproba esta accion. Si no la reconoces, rechazala.</p>
          <p style="margin:24px 0">
            <a href="${approveUrl.toString()}" style="background:#111827;color:#fff;padding:12px 16px;border-radius:8px;text-decoration:none;display:inline-block">Si, soy yo</a>
          </p>
          <p><a href="${rejectUrl.toString()}" style="color:#b91c1c">No fui yo</a></p>
          <p style="font-size:13px;color:#6b7280">Este enlace vence a los 5 minutos. No compartas este correo.</p>
        </div>
      `,
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`email_send_failed:${response.status}:${text.slice(0, 120)}`);
  }
}

export async function createEmailChallenge(
  admin: SupabaseAdmin,
  input: {
    userId: string;
    role: string;
    deviceId: string | null;
    purpose: string;
    email: string;
    riskScore?: number;
    req: Request;
    metadata?: Record<string, unknown>;
  },
) {
  const fingerprint = await requestFingerprint(input.req);
  const rate = await enforceChallengeRateLimit(admin, {
    userId: input.userId,
    deviceId: input.deviceId,
    ipHash: fingerprint.ip_hash,
    channel: "email",
  });
  if (!rate.ok) throw new Error(rate.error);
  const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
  const { data: challenge, error } = await admin
    .from("auth_verification_challenges")
    .insert({
      user_id: input.userId,
      actor_role: input.role,
      device_id: input.deviceId,
      channel: "email",
      purpose: input.purpose,
      status: "pending",
      risk_score: Number(input.riskScore || 0),
      expires_at: expiresAt,
      ip_hash: fingerprint.ip_hash,
      user_agent_hash: fingerprint.user_agent_hash,
      metadata_json: {
        ...(input.metadata || {}),
        email_masked: input.email.replace(/^(.).+(@.+)$/, "$1***$2"),
      },
    })
    .select("id,user_id,actor_role,device_id,channel,purpose,status,expires_at")
    .single();
  if (error) throw error;

  await sendVerificationEmail({
    to: input.email,
    role: input.role,
    challengeId: challenge.id,
    purpose: input.purpose,
    expiresAt,
  });

  await auditPhoneEvent(admin, {
    userId: input.userId,
    eventType: "auth_email_challenge_created",
    entityId: challenge.id,
    req: input.req,
    metadata: {
      actor_role: input.role,
      purpose: input.purpose,
      channel: "email",
      device_id: input.deviceId,
      status: "pending",
    },
  });

  return challenge;
}

export async function hasPushDevice(admin: SupabaseAdmin, userId: string) {
  const { data, error } = await admin
    .from("svc_user_devices")
    .select("id,device_id,platform,last_seen_at")
    .eq("user_id", userId)
    .eq("active", true)
    .eq("notifications_enabled", true)
    .not("push_token", "is", null)
    .order("last_seen_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] ?? null;
}

export function fallbackList(context: { email?: string | null; phone?: string | null }) {
  const flags = securityFlagsFromEnv();
  const fallbacks = [];
  if (flags.ENABLE_EMAIL_FALLBACK && context.email) fallbacks.push("email");
  if (flags.ENABLE_WHATSAPP_FALLBACK && context.phone) fallbacks.push("whatsapp");
  if (flags.ENABLE_SMS_FALLBACK && context.phone) fallbacks.push("sms");
  return fallbacks;
}

export async function resolveSecurityContext(admin: SupabaseAdmin, req: Request, body: Record<string, unknown>, user: { id: string; email?: string | null }) {
  const role = actorRoleFromBody(body);
  const purpose = normalizePurpose(body.purpose);
  const device = await deviceContextFromBody(req, body, user.id);
  const context = await resolveActorContext(admin, user, role);
  const risk = await evaluateAuthRisk(admin, context, device, purpose as any);
  const phone = context.profile?.phone_number ?? context.provider?.phone ?? null;
  return { role, purpose, device, context, risk, phone, email: user.email ?? context.profile?.email ?? null };
}
