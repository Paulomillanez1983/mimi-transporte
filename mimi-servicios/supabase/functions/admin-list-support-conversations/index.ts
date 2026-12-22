import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) throw new Error("Missing Authorization");

    const token = authHeader.replace(/^Bearer\s+/i, "");
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const { data: userData, error: authError } = await supabase.auth.getUser(token);
    const user = userData?.user;

    if (authError || !user) {
      return new Response(JSON.stringify({ ok: false, error: "Invalid JWT" }), {
        status: 401,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const { data: adminUser, error: adminError } = await supabase
      .from("admin_users")
      .select("user_id,role,active")
      .eq("user_id", user.id)
      .eq("active", true)
      .maybeSingle();

    if (adminError || !adminUser) {
      return new Response(JSON.stringify({ ok: false, error: "Forbidden" }), {
        status: 403,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    const { data: conversations, error } = await supabase
      .from("svc_conversations")
      .select(`
        id,
        request_id,
        client_user_id,
        provider_user_id,
        status,
        app_context,
        subject,
        participant_role,
        admin_status,
        assigned_admin_user_id,
        unread_admin_count,
        metadata_json,
        last_message_at,
        last_message_preview,
        created_at,
        updated_at,
        svc_messages (
          id,
          conversation_id,
          sender_user_id,
          sender_role,
          message_type,
          body,
          metadata_json,
          attachments_json,
          delivery_status,
          read_at,
          created_at
        )
      `)
      .order("last_message_at", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false });

    if (error) throw error;

    // La bandeja de soporte mostraba "Usuario" en todas las filas: se completa email y nombre
    // del participante (cliente o prestador) buscando en los perfiles por user_id.
    const rows = (conversations ?? []) as Array<Record<string, unknown>>;
    const userIds = Array.from(
      new Set(
        rows
          .flatMap((c) => [c.client_user_id, c.provider_user_id])
          .filter(Boolean)
          .map((value) => String(value))
      )
    );

    const contactByUser = new Map<string, { email: string; full_name: string }>();
    if (userIds.length) {
      const [trust, clientProfiles, providers] = await Promise.all([
        supabase.from("customer_trust_profiles").select("user_id,email,full_name").in("user_id", userIds),
        supabase.from("svc_client_profiles").select("user_id,email,full_name").in("user_id", userIds),
        supabase.from("svc_providers").select("user_id,email,full_name").in("user_id", userIds)
      ]);
      const add = (list: unknown) => {
        for (const item of (list ?? []) as Array<Record<string, unknown>>) {
          if (!item.user_id || !item.email) continue;
          contactByUser.set(String(item.user_id), {
            email: String(item.email),
            full_name: item.full_name ? String(item.full_name) : ""
          });
        }
      };
      add(trust.data);
      add(clientProfiles.data);
      add(providers.data);
    }

    const enriched = rows.map((conversation) => {
      const role = String(conversation.participant_role || "").toLowerCase();
      const targetId = role === "provider"
        ? String(conversation.provider_user_id || conversation.client_user_id || "")
        : String(conversation.client_user_id || conversation.provider_user_id || "");
      const contact = contactByUser.get(targetId);
      return {
        ...conversation,
        email: contact?.email || "",
        name: contact?.full_name || ""
      };
    });

    return new Response(JSON.stringify({
      ok: true,
      conversations: enriched
    }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  } catch (error) {
    return new Response(JSON.stringify({
      ok: false,
      error: error instanceof Error ? error.message : "Unexpected error"
    }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" }
    });
  }
});
