import { createClient, type SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-paystack-signature",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

type PaystackTransaction = {
  reference?: unknown;
  status?: unknown;
  amount?: unknown;
  currency?: unknown;
  metadata?: unknown;
};

type PaystackMetadata = {
  user_id?: unknown;
  plan?: unknown;
  custom_ziza_number?: unknown;
};

class PaymentError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function parseMetadata(value: unknown): PaystackMetadata | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as PaystackMetadata;
}

function constantTimeHexMatch(actual: string, expected: Uint8Array) {
  if (!/^[0-9a-f]{128}$/i.test(actual)) return false;
  const actualBytes = new Uint8Array(64);
  for (let index = 0; index < actualBytes.length; index += 1) {
    actualBytes[index] = Number.parseInt(actual.slice(index * 2, index * 2 + 2), 16);
  }
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= actualBytes[index] ^ expected[index];
  }
  return mismatch === 0;
}

async function verifyWebhookSignature(rawBody: string, signature: string | null, secret: string) {
  if (!signature) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody)));
  return constantTimeHexMatch(signature, digest);
}

async function fetchVerifiedTransaction(reference: string, secret: string): Promise<PaystackTransaction> {
  const response = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${secret}`, Accept: "application/json" } },
  );
  const result = await response.json().catch(() => null) as {
    status?: unknown;
    message?: unknown;
    data?: PaystackTransaction;
  } | null;
  if (!response.ok || result?.status !== true || !result.data) {
    throw new PaymentError(
      "Paystack could not verify this transaction.",
      response.status >= 500 || response.status === 429 ? 502 : 400,
    );
  }
  return result.data;
}

function expectedAmount(plan: unknown) {
  if (plan === "monthly") return 250000;
  if (plan === "lifetime") return 1000000;
  if (plan === "vanity") return 300000;
  return null;
}

async function applyVerifiedTransaction(
  transaction: PaystackTransaction,
  expectedUserId: string | null,
  admin: SupabaseClient,
) {
  if (transaction.status !== "success" || typeof transaction.reference !== "string") {
    throw new Error("The Paystack transaction is not successful.");
  }
  const metadata = parseMetadata(transaction.metadata);
  const plan = metadata?.plan;
  const amount = expectedAmount(plan);
  if (!metadata || (plan !== "monthly" && plan !== "lifetime" && plan !== "vanity")
    || amount === null
    || typeof transaction.amount !== "number"
    || !Number.isSafeInteger(transaction.amount)
    || transaction.amount !== amount
    || typeof transaction.currency !== "string"
    || transaction.currency !== "NGN"
    || typeof metadata.user_id !== "string"
    || (expectedUserId !== null && metadata.user_id !== expectedUserId)) {
    throw new Error("The payment details do not match an eligible Ziza purchase.");
  }

  const customNumber = plan === "vanity" ? metadata.custom_ziza_number : null;
  if (plan === "vanity" && (typeof customNumber !== "string" || !/^[0-9]{10}$/.test(customNumber))) {
    throw new Error("The vanity-number purchase is missing a valid 10-digit Ziza Number.");
  }
  if (plan !== "vanity" && metadata.custom_ziza_number != null) {
    throw new Error("The payment contains an invalid vanity-number selection.");
  }

  const { data, error } = await admin.rpc("apply_paystack_payment", {
    p_user_id: metadata.user_id,
    p_reference: transaction.reference,
    p_amount_kobo: transaction.amount,
    p_currency: transaction.currency,
    p_plan: plan,
    p_custom_ziza_number: customNumber as string | null,
  });
  if (error) {
    console.error("Could not apply verified Paystack payment.", error.message);
    if (error.message.includes("That Ziza Number was just taken")
      || error.message.includes("reservation expired during payment")) {
      throw new PaymentError(error.message, 409);
    }
    throw new PaymentError("Payment was verified but could not be applied. Retry verification or contact Ziza support with your reference.", 500);
  }
  if (data !== true) throw new Error("Paystack payment could not be applied.");
  return { reference: transaction.reference, user_id: metadata.user_id, plan };
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "Payment verification is not configured on the server." }, 503);
  }
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  if (request.headers.has("x-paystack-signature")) {
    const rawBody = await request.text();
    try {
      const signatureValid = await verifyWebhookSignature(
        rawBody,
        request.headers.get("x-paystack-signature"),
        secret,
      );
      if (!signatureValid) return jsonResponse({ error: "Invalid Paystack webhook signature." }, 401);
      const webhook = JSON.parse(rawBody) as { event?: unknown; data?: { reference?: unknown } };
      if (webhook.event !== "charge.success") return jsonResponse({ received: true, ignored: true });
      if (typeof webhook.data?.reference !== "string") {
        return jsonResponse({ error: "Paystack webhook is missing a transaction reference." }, 400);
      }
      const transaction = await fetchVerifiedTransaction(webhook.data.reference, secret);
      if (transaction.reference !== webhook.data.reference) {
        return jsonResponse({ error: "Paystack transaction reference did not match its webhook." }, 400);
      }
      const payment = await applyVerifiedTransaction(transaction, null, admin);
      return jsonResponse({ received: true, verified: true, payment });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not process Paystack webhook.";
      return jsonResponse({ error: message }, error instanceof PaymentError ? error.status : 400);
    }
  }

  const authorization = request.headers.get("Authorization");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!authorization?.startsWith("Bearer ") || !anonKey) {
    return jsonResponse({ error: "Authentication is required." }, 401);
  }
  const callerClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data: { user }, error: authError } = await callerClient.auth.getUser();
  if (authError || !user) return jsonResponse({ error: "The session is invalid or expired." }, 401);

  let body: { reference?: unknown };
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Request body must be valid JSON." }, 400);
  }
  if (typeof body.reference !== "string" || body.reference.length < 1 || body.reference.length > 100) {
    return jsonResponse({ error: "A valid Paystack transaction reference is required." }, 400);
  }

  try {
    const transaction = await fetchVerifiedTransaction(body.reference, secret);
    if (transaction.reference !== body.reference) {
      return jsonResponse({ error: "Paystack transaction reference did not match the request." }, 400);
    }
    const payment = await applyVerifiedTransaction(transaction, user.id, admin);
    return jsonResponse({ verified: true, payment });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not verify Paystack payment.";
    return jsonResponse({ error: message }, error instanceof PaymentError ? error.status : 400);
  }
});
