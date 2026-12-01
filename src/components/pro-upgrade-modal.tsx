"use client";

import { useEffect, useState } from "react";
import { Check, Crown, LoaderCircle, Sparkles, X } from "lucide-react";
import type { Profile } from "@/lib/database.types";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

const PAYSTACK_PUBLIC_KEY = process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY?.trim()
  || "pk_test_abc9a940bb2229a56aebb0e7ebd98f8fdf0a8d7d";

type Plan = "monthly" | "lifetime" | "vanity";
type CheckoutTransaction = { reference: string };
type PaystackOptions = {
  key: string;
  email: string;
  amount: number;
  currency: "NGN";
  metadata: {
    user_id: string;
    plan: Plan;
    custom_ziza_number: string | null;
  };
  onSuccess: (transaction: CheckoutTransaction) => void;
  onCancel: () => void;
  onError: (error: { message: string }) => void;
};
type Availability = { state: "empty" | "checking" | "available" | "taken" | "error"; message: string };

function getPaystackEmail(email: string | null | undefined, username: string) {
  const normalizedEmail = email?.trim();
  if (normalizedEmail && !normalizedEmail.toLowerCase().endsWith(".invalid")) return normalizedEmail;

  const cleanUsername = username.replace(/[^a-zA-Z0-9]/g, "") || "user";
  return `${cleanUsername}@zizaapp.com`;
}

declare global {
  interface Window {
    PaystackPop?: new () => { newTransaction: (options: PaystackOptions) => void };
  }
}

let paystackScriptPromise: Promise<void> | null = null;

function loadPaystackInline() {
  if (typeof window === "undefined") return Promise.reject(new Error("Paystack checkout is only available in a browser."));
  if (window.PaystackPop) return Promise.resolve();
  if (!paystackScriptPromise) {
    paystackScriptPromise = new Promise<void>((resolve, reject) => {
      let script = document.querySelector<HTMLScriptElement>("#paystack-inline-script");
      if (!script) {
        script = document.createElement("script");
        script.id = "paystack-inline-script";
        script.src = "https://js.paystack.co/v2/inline.js";
        script.async = true;
        document.head.appendChild(script);
      }
      script.addEventListener("load", () => {
        if (window.PaystackPop) resolve();
        else reject(new Error("Paystack checkout did not initialize."));
      }, { once: true });
      script.addEventListener("error", () => reject(new Error("Could not load Paystack checkout.")), { once: true });
      if (window.PaystackPop) resolve();
    }).catch((error: unknown) => {
      paystackScriptPromise = null;
      throw error;
    });
  }
  return paystackScriptPromise;
}

async function getFunctionErrorMessage(error: unknown) {
  if (typeof error === "object" && error !== null && "context" in error && error.context instanceof Response) {
    const body = await error.context.clone().json().catch(() => null) as { error?: unknown } | null;
    if (typeof body?.error === "string") return body.error;
  }
  return error instanceof Error ? error.message : "Could not verify this Paystack payment.";
}

const perks = [
  "10 GB private Vault",
  "Vanity Ziza Number",
  "Custom app icons and chat themes",
  "HD screen share",
  "Exclusive Pro badge",
];

const products: Array<{ value: Plan; title: string; price: string; description: string; amount: number }> = [
  { value: "monthly", title: "Ziza Pro Monthly", price: "₦2,500", description: "30 days · does not auto-renew", amount: 250000 },
  { value: "lifetime", title: "Ziza Pro Lifetime", price: "₦10,000", description: "One payment · permanent access", amount: 1000000 },
  { value: "vanity", title: "Custom Vanity Number", price: "₦3,000", description: "Choose an available 10-digit number", amount: 300000 },
];

export function ProUpgradeModal({
  onClose,
  onVerified,
}: {
  onClose: () => void;
  onVerified?: (profile: Profile) => void;
}) {
  const supabase = getSupabaseBrowserClient();
  const [selectedPlan, setSelectedPlan] = useState<Plan>("monthly");
  const [customNumber, setCustomNumber] = useState("");
  const [availability, setAvailability] = useState<Availability>({ state: "empty", message: "" });
  const [user, setUser] = useState<{ id: string; email: string; username: string } | null>(null);
  const [checkoutReady, setCheckoutReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    if (!supabase) {
      setError("Supabase is not configured. Sign in and try again.");
      return () => { active = false; };
    }

    void Promise.all([
      loadPaystackInline(),
      supabase.auth.getUser(),
    ]).then(async ([, { data, error: authError }]) => {
      if (authError) throw authError;
      if (!data.user) throw new Error("Sign in before purchasing Ziza Pro.");
      const { data: profile, error: profileError } = await supabase
        .from("profiles")
        .select("username")
        .eq("id", data.user.id)
        .single();
      if (profileError) throw profileError;
      if (!active) return;
      setUser({
        id: data.user.id,
        email: getPaystackEmail(data.user.email, profile.username),
        username: profile.username,
      });
      setCheckoutReady(true);
    }).catch((caught: unknown) => {
      if (active) setError(caught instanceof Error ? caught.message : "Could not prepare Paystack checkout.");
    });

    return () => { active = false; };
  }, [supabase]);

  useEffect(() => {
    if (selectedPlan !== "vanity") return;
    if (!/^[0-9]{10}$/.test(customNumber)) {
      setAvailability({
        state: customNumber.length ? "error" : "empty",
        message: customNumber.length ? "Enter exactly 10 digits." : "",
      });
      return;
    }
    if (!supabase || !user) return;

    let active = true;
    setAvailability({ state: "checking", message: "Checking availability…" });
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const { data, error: checkError } = await supabase.rpc("reserve_ziza_number", { p_ziza_number: customNumber });
          if (!active) return;
          if (checkError) {
            setAvailability({ state: "error", message: checkError.message });
          } else if (data) {
            setAvailability({ state: "available", message: "Available — held for 30 minutes while you check out." });
          } else {
            setAvailability({ state: "taken", message: "That number is already reserved. Try another." });
          }
        } catch (caught) {
          if (!active) return;
          setAvailability({
            state: "error",
            message: caught instanceof Error ? caught.message : "Could not check Ziza Number availability.",
          });
        }
      })();
    }, 350);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [customNumber, selectedPlan, supabase, user]);

  async function completePayment(reference: string, plan: Plan) {
    if (!supabase || !user) {
      setError("Your sign-in session is unavailable. Sign in again before retrying.");
      setBusy(false);
      return;
    }
    try {
      const { data: verification, error: verifyError } = await supabase.functions.invoke("verify-paystack", {
        body: { reference },
      });
      if (verifyError) throw new Error(await getFunctionErrorMessage(verifyError));
      if (typeof verification !== "object" || verification === null
        || !("verified" in verification) || verification.verified !== true) {
        throw new Error("Paystack verification did not confirm this payment.");
      }
      const { data: updatedProfile, error: profileError } = await supabase
        .from("profiles")
        .select("*")
        .eq("id", user.id)
        .single();
      if (profileError) throw profileError;
      onVerified?.(updatedProfile);
      const message = plan === "vanity"
        ? "🎉 Your custom Ziza Number is ready!"
        : "🎉 Ziza Pro unlocked!";
      window.dispatchEvent(new CustomEvent("ziza-toast", { detail: message }));
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not verify this Paystack payment.");
      setBusy(false);
    }
  }

  function startCheckout() {
    setError("");
    if (!checkoutReady || !user || !window.PaystackPop) {
      setError("Paystack is still loading. Please try again in a moment.");
      return;
    }
    if (selectedPlan === "vanity" && availability.state !== "available") {
      setError("Choose a Ziza Number that has been confirmed available.");
      return;
    }
    const product = products.find((entry) => entry.value === selectedPlan);
    if (!product) {
      setError("Select a valid purchase option.");
      return;
    }
    setBusy(true);
    try {
      const checkout = new window.PaystackPop();
      checkout.newTransaction({
        key: PAYSTACK_PUBLIC_KEY,
        email: user.email,
        amount: product.amount,
        currency: "NGN",
        metadata: {
          user_id: user.id,
          plan: selectedPlan,
          custom_ziza_number: selectedPlan === "vanity" ? customNumber : null,
        },
        onSuccess: (transaction) => {
          if (typeof transaction.reference !== "string" || !transaction.reference) {
            setError("Paystack did not return a transaction reference.");
            setBusy(false);
            return;
          }
          void completePayment(transaction.reference, selectedPlan);
        },
        onCancel: () => setBusy(false),
        onError: (checkoutError) => {
          setError(checkoutError.message || "Paystack could not initialize checkout.");
          setBusy(false);
        },
      });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not start Paystack checkout.");
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget && !busy) onClose();
    }}>
      <section className="pro-upgrade-modal" role="dialog" aria-modal="true" aria-labelledby="pro-upgrade-title">
        <button className="icon-button pro-modal-close" type="button" aria-label="Close upgrade dialog" onClick={onClose} disabled={busy}><X size={16} /></button>
        <div className="pro-modal-mark"><Crown size={24} /></div>
        <span className="auth-kicker">MORE ROOM TO BE YOU</span>
        <h2 id="pro-upgrade-title">Upgrade to Ziza Pro</h2>
        <p>Choose your plan or claim a custom 10-digit Ziza Number.</p>
        <ul className="pro-perks">{perks.map((perk) => <li key={perk}><Check size={15} />{perk}</li>)}</ul>

        <div className="pro-products" role="radiogroup" aria-label="Choose a purchase">
          {products.map((product) => (
            <button
              className={`pro-product ${selectedPlan === product.value ? "active" : ""}`}
              type="button"
              role="radio"
              aria-checked={selectedPlan === product.value}
              key={product.value}
              onClick={() => { setSelectedPlan(product.value); setError(""); }}
              disabled={busy}
            >
              <span className="pro-product-copy"><strong>{product.title}</strong><small>{product.description}</small></span>
              <span className="pro-product-price">{product.price}{product.value === "monthly" && <small>/mo</small>}</span>
            </button>
          ))}
        </div>

        {selectedPlan === "vanity" && (
          <div className="vanity-number-field">
            <label htmlFor="vanity-ziza-number">Your custom Ziza Number</label>
            <input
              id="vanity-ziza-number"
              inputMode="numeric"
              autoComplete="off"
              maxLength={10}
              pattern="[0-9]{10}"
              placeholder="10 digits"
              value={customNumber}
              onChange={(event) => setCustomNumber(event.target.value.replace(/\D/g, "").slice(0, 10))}
              disabled={busy}
            />
            {availability.message && <span className={`vanity-availability ${availability.state}`} role="status">{availability.message}</span>}
          </div>
        )}

        <button className="primary-button pro-checkout" type="button" onClick={startCheckout}
          disabled={busy || !checkoutReady || (selectedPlan === "vanity" && availability.state !== "available")}>
          {busy ? <><LoaderCircle size={15} className="spin-icon" /> Verifying payment…</>
            : !checkoutReady ? <><LoaderCircle size={15} className="spin-icon" /> Preparing secure checkout…</>
              : <><Sparkles size={15} /> Continue to secure checkout</>}
        </button>
        <p className="pro-payment-note">Payments are verified securely by Ziza before access is changed. Monthly purchases cover 30 days and do not auto-renew.</p>
        {error && <p className="inline-error pro-payment-error" role="alert">{error}</p>}
        {user && <span className="pro-checkout-email">Paying as {user.email}</span>}
        <button className="text-button" type="button" onClick={onClose} disabled={busy}>Maybe later</button>
      </section>
    </div>
  );
}
