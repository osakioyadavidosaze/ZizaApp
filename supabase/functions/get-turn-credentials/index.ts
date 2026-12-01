import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const googleStunServers = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function hasIceServers(value: unknown): value is { iceServers: unknown[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const iceServers = (value as Record<string, unknown>).iceServers;
  return Array.isArray(iceServers) && iceServers.length > 0;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return jsonResponse({ error: "Authentication is required." }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!supabaseUrl || !anonKey) {
    return jsonResponse({ error: "Supabase function credentials are not configured." }, 503);
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error: authError } = await callerClient.auth.getUser();
  if (authError || !user) return jsonResponse({ error: "The session is invalid or expired." }, 401);

  const tokenId = Deno.env.get("CLOUDFLARE_TURN_TOKEN_ID");
  const apiToken = Deno.env.get("CLOUDFLARE_TURN_API_TOKEN");
  if (!tokenId || !apiToken) return jsonResponse({ iceServers: googleStunServers });

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: 86400 }),
      },
    );
    const result = await response.json().catch(() => null) as unknown;
    if (!response.ok || !hasIceServers(result)) {
      console.error("Cloudflare TURN credentials request failed.", response.status);
      return jsonResponse({ error: "Could not generate Cloudflare TURN credentials." }, 502);
    }
    return jsonResponse(result as Record<string, unknown>, 200);
  } catch (error) {
    console.error("Cloudflare TURN credentials request failed.", error);
    return jsonResponse({ error: "Could not generate Cloudflare TURN credentials." }, 502);
  }
});
