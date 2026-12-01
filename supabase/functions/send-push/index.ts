import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function base64Url(value: Uint8Array | string) {
  const binary = typeof value === "string"
    ? value
    : Array.from(value, (byte) => String.fromCharCode(byte)).join("");
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function decodePrivateKey(pem: string) {
  const base64 = pem.replace(/\\n/g, "\n").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function getFirebaseAccessToken(clientEmail: string, privateKeyPem: string) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(JSON.stringify({
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/firebase.messaging",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsignedToken = `${header}.${claims}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    decodePrivateKey(privateKeyPem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsignedToken),
  ));
  const assertion = `${unsignedToken}.${base64Url(signature)}`;
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) throw new Error("Firebase authentication failed.");
  const result = await response.json() as { access_token?: string };
  if (!result.access_token) throw new Error("Firebase did not return an access token.");
  return result.access_token;
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return jsonResponse({ error: "Authentication is required." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !anonKey || !serviceRoleKey) {
    return jsonResponse({ error: "Supabase function credentials are not configured." }, 503);
  }

  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error: authError } = await callerClient.auth.getUser();
  if (authError || !user) return jsonResponse({ error: "The session is invalid or expired." }, 401);

  let payload: { kind?: unknown; message_id?: unknown; conversation_id?: unknown; call_id?: unknown };
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Request body must be valid JSON." }, 400);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  let conversationId: string;
  let eventId: string;
  let title: string;
  let body: string;
  let messageId: string | null = null;

  if (payload.kind === "message" && typeof payload.message_id === "string") {
    const { data: message, error } = await admin.from("messages")
      .select("id,conversation_id,sender_id,type")
      .eq("id", payload.message_id)
      .maybeSingle();
    if (error) return jsonResponse({ error: "Could not verify the message." }, 500);
    if (!message || message.sender_id !== user.id) return jsonResponse({ error: "Message not found." }, 404);
    conversationId = message.conversation_id;
    eventId = message.id;
    messageId = message.id;
    title = "New Ziza message";
    body = message.type === "voice" ? "You received a voice message."
      : message.type === "image" ? "You received a photo."
        : message.type === "video" ? "You received a video."
          : message.type === "call" ? "You have a call update."
            : "You received a new message.";
  } else if (payload.kind === "call"
    && typeof payload.conversation_id === "string"
    && typeof payload.call_id === "string") {
    conversationId = payload.conversation_id;
    eventId = payload.call_id;
    title = "Incoming Ziza call";
    body = "Open Ziza to answer the call.";
  } else {
    return jsonResponse({ error: "Unsupported notification event." }, 400);
  }

  const { data: senderMembership, error: senderMembershipError } = await admin.from("conversation_members")
    .select("user_id")
    .eq("conversation_id", conversationId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (senderMembershipError) return jsonResponse({ error: "Could not verify conversation membership." }, 500);
  if (!senderMembership) return jsonResponse({ error: "You are not a member of this conversation." }, 403);

  const { data: members, error: membersError } = await admin.from("conversation_members")
    .select("user_id")
    .eq("conversation_id", conversationId)
    .neq("user_id", user.id);
  if (membersError) return jsonResponse({ error: "Could not load notification recipients." }, 500);
  const recipientIds = (members ?? []).map((member) => member.user_id);
  if (!recipientIds.length) return jsonResponse({ ok: true, skipped: true });

  const projectId = Deno.env.get("FCM_PROJECT_ID");
  const clientEmail = Deno.env.get("FCM_CLIENT_EMAIL");
  const privateKey = Deno.env.get("FCM_PRIVATE_KEY");
  if (!projectId || !clientEmail || !privateKey) {
    return jsonResponse({ ok: true, skipped: true });
  }

  const { data: tokens, error: tokenError } = await admin.from("push_tokens")
    .select("user_id,token")
    .in("user_id", recipientIds);
  if (tokenError && ["42P01", "PGRST205"].includes(tokenError.code)) {
    return jsonResponse({ ok: true, skipped: true });
  }
  if (tokenError) return jsonResponse({ error: "Could not load push notification registrations." }, 500);
  if (!tokens?.length) return jsonResponse({ ok: true, skipped: true });

  try {
    const accessToken = await getFirebaseAccessToken(clientEmail, privateKey);
    const deliveries = await Promise.all(tokens.map(async ({ token }) => {
      const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title, body },
            data: {
              route: "/chat/",
              conversation_id: conversationId,
              ...(messageId ? { message_id: messageId } : { call_id: eventId }),
            },
            android: {
              priority: "HIGH",
              notification: {
                channel_id: "ziza_messages",
                sound: "ziza_notification",
                tag: `${payload.kind}:${eventId}`,
              },
            },
          },
        }),
      });
      if (response.ok) return { token, ok: true, invalid: false };
      const result = await response.json().catch(() => ({})) as {
        error?: { details?: Array<{ errorCode?: string }> };
      };
      const invalid = response.status === 404
        || result.error?.details?.some((detail) => detail.errorCode === "UNREGISTERED") === true;
      return { token, ok: false, invalid };
    }));

    const invalidTokens = deliveries.filter((delivery) => delivery.invalid).map((delivery) => delivery.token);
    if (invalidTokens.length) {
      const { error } = await admin.from("push_tokens").delete().in("token", invalidTokens);
      if (error) console.error("Could not remove expired push tokens.", error.message);
    }
    if (deliveries.some((delivery) => !delivery.ok && !delivery.invalid)) {
      return jsonResponse({ error: "Firebase rejected one or more push notifications." }, 502);
    }
    return jsonResponse({ sent: deliveries.filter((delivery) => delivery.ok).length });
  } catch (error) {
    console.error("Push delivery failed.", error);
    return jsonResponse({ error: "Push notification delivery failed." }, 502);
  }
});
