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
import { cleanText } from "../_shared/auth-device.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);

  try {
    const { supabaseUrl, serviceRoleKey, anonKey } = requiredEnv();
    const user = await requireUser(req, supabaseUrl, anonKey);
    const body = await req.json().catch(() => ({}));
    const challengeId = cleanText(body.challenge_id || body.challengeId, 80);
    if (!challengeId) return json({ ok: false, code: "challenge_id_required", error: "challenge_id_required", correlation_id: correlationId }, 400);

    const admin = createClient(supabaseUrl, serviceRoleKey);
    const { data: challenge, error } = await admin
      .from("auth_verification_challenges")
      .select("id,status,channel,purpose,expires_at,approved_at,rejected_at")
      .eq("id", challengeId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    if (!challenge) return json({ ok: false, code: "challenge_not_found", error: "challenge_not_found", correlation_id: correlationId }, 404);

    let status = challenge.status;
    if (status === "pending" && Date.parse(challenge.expires_at) <= Date.now()) {
      status = "expired";
      await admin.from("auth_verification_challenges").update({ status }).eq("id", challenge.id);
    }

    return json({
      ok: true,
      challenge_id: challenge.id,
      status,
      channel: challenge.channel,
      purpose: challenge.purpose,
      expires_at: challenge.expires_at,
      approved_at: challenge.approved_at,
      rejected_at: challenge.rejected_at,
      correlation_id: correlationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    phoneLog("auth_check_challenge_failed", { correlation_id: correlationId, error: message });
    return json({ ok: false, code: message, error: message, correlation_id: correlationId }, message === "AUTH_REQUIRED" ? 401 : 400);
  }
});
