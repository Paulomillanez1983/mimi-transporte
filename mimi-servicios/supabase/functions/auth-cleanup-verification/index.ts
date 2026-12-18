import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import {
  corsHeaders,
  getCorrelationId,
  json,
  phoneLog,
  requiredEnv,
} from "../_shared/client-phone.ts";

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: corsHeaders });
  if (req.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

  const correlationId = getCorrelationId(req);
  const workerSecret = Deno.env.get("INTERNAL_WORKER_SECRET");
  const providedSecret = req.headers.get("x-worker-secret") || "";
  if (!workerSecret || providedSecret !== workerSecret) {
    return json({ ok: false, error: "worker_unauthorized", correlation_id: correlationId }, 401);
  }

  try {
    const { supabaseUrl, serviceRoleKey } = requiredEnv();
    const admin = createClient(supabaseUrl, serviceRoleKey);
    const { data: expiredCount, error: rpcError } = await admin.rpc("auth_expire_pending_challenges");
    if (rpcError) throw rpcError;

    const retentionCutoff = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString();
    const { count: oldChallengeCount, error: oldError } = await admin
      .from("auth_verification_challenges")
      .delete({ count: "exact" })
      .in("status", ["expired", "failed"])
      .lt("created_at", retentionCutoff);
    if (oldError) throw oldError;

    phoneLog("auth_cleanup_verification_completed", {
      correlation_id: correlationId,
      expired_count: expiredCount || 0,
      deleted_old_count: oldChallengeCount || 0,
    });

    return json({
      ok: true,
      expired_count: expiredCount || 0,
      deleted_old_count: oldChallengeCount || 0,
      correlation_id: correlationId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unexpected_error";
    phoneLog("auth_cleanup_verification_failed", { correlation_id: correlationId, error: message });
    return json({ ok: false, error: message, correlation_id: correlationId }, 500);
  }
});
