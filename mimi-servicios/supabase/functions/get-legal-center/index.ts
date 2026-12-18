// supabase/functions/get-legal-center/index.ts
import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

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

function corsHeadersForOrigin(origin: string) {
  const allowOrigin = configuredAllowedOrigins().has(origin) || isLocalDevOrigin(origin)
    ? origin
    : "https://mimigo.com.ar";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-correlation-id",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  };
}

function corsHeadersForRequest(req: Request) {
  return corsHeadersForOrigin(req.headers.get("Origin") || "");
}

function fallbackCorsHeaders() {
  return corsHeadersForOrigin("https://mimigo.com.ar");
}

serve(async (req)=>{
  const corsHeaders = corsHeadersForRequest(req);
  const respondJson = (data: unknown, status = 200) => json(data, status, corsHeaders);
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders
    });
  }
  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return respondJson({
        error: "Missing bearer token"
      }, 401);
    }
    const token = authHeader.replace("Bearer ", "");
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
    if (!supabaseUrl || !serviceRoleKey) {
      return respondJson({ error: "Missing Supabase env" }, 500);
    }
    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return respondJson({
        error: "Invalid JWT"
      }, 401);
    }
    const body = await req.json();
    const { actor_type } = body ?? {};
    if (!actor_type) {
      return respondJson({
        error: "Missing actor_type"
      }, 400);
    }
    const normalizedActorType = actor_type === "client" ? "user" : actor_type;
    const allowedActorTypes = [
      "user",
      "provider",
      "admin"
    ];
    if (!allowedActorTypes.includes(normalizedActorType)) {
      return respondJson({
        error: "Invalid actor_type"
      }, 400);
    }
    const { data: docs, error: docsError } = await supabase.from("legal_documents").select("code, actor_type, title, is_mandatory").eq("status", "active").in("actor_type", [
      normalizedActorType,
      actor_type,
      "all"
    ]);
    if (docsError) {
      return respondJson({
        error: docsError.message
      }, 400);
    }
    const result = [];
    for (const doc of docs ?? []){
      const { data: version } = await supabase.from("legal_versions").select("version, version_label, content_markdown, effective_at").eq("document_code", doc.code).eq("is_published", true).order("effective_at", {
        ascending: false
      }).limit(1).maybeSingle();
      const { data: hash } = await supabase.from("document_hashes").select("hash_sha256").eq("document_code", doc.code).eq("version", version?.version ?? "").maybeSingle();
      const { data: acceptance } = await supabase.from("legal_acceptances").select("accepted_at").eq("user_id", user.id).eq("actor_type", normalizedActorType).eq("document_code", doc.code).eq("document_version", version?.version ?? "").eq("accepted", true).maybeSingle();
      result.push({
        code: doc.code,
        actor_type: doc.actor_type,
        title: doc.title,
        is_mandatory: doc.is_mandatory,
        version: version?.version ?? null,
        version_label: version?.version_label ?? null,
        content_markdown: version?.content_markdown ?? null,
        effective_at: version?.effective_at ?? null,
        hash_sha256: hash?.hash_sha256 ?? null,
        accepted: !!acceptance,
        accepted_at: acceptance?.accepted_at ?? null
      });
    }
    return respondJson({
      ok: true,
      actor_type: normalizedActorType,
      actor_type_received: actor_type,
      documents: result
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unexpected error";
    return respondJson({
      error: message
    }, 500);
  }
});
function json(data: unknown, status = 200, corsHeaders = fallbackCorsHeaders()) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}
