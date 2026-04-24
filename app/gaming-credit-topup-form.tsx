"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { CardElement, Elements, useElements, useStripe } from "@stripe/react-stripe-js";

type Props = {
  customerId: string;
  amountSgd: number;
  accent: string;
  onSuccess: (newBalance: number) => void;
  onCancel: () => void;
  onError: (message: string) => void;
  /** Set when a PaymentIntent was already created (e.g. from parent POST) — skip creating another. */
  initialClientSecret?: string | null;
};

function returnUrlForStripe(): string {
  if (typeof window === "undefined") return "";
  const u = new URL(window.location.href);
  u.hash = "";
  return u.toString();
}

type InnerProps = Props & { clientSecret: string };

function TopUpFormInner({ customerId, amountSgd, accent, clientSecret, onSuccess, onCancel, onError }: InnerProps) {
  const stripe = useStripe();
  const elements = useElements();
  const [busy, setBusy] = useState(false);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!stripe || !elements) {
      onError("Payment is still loading. Try again in a moment.");
      return;
    }
    const card = elements.getElement(CardElement);
    if (!card) {
      onError("Card field is not ready.");
      return;
    }
    setBusy(true);
    onError("");

    const { error, paymentIntent } = await stripe.confirmCardPayment(clientSecret, {
      payment_method: { card },
      return_url: returnUrlForStripe(),
    });

    if (error) {
      onError(error.message ?? "Payment was not completed");
      setBusy(false);
      return;
    }
    if (paymentIntent?.status === "succeeded" && paymentIntent.id) {
      const res = await fetch("/api/credit-topup-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, paymentIntentId: paymentIntent.id }),
      });
      const data = (await res.json()) as { error?: string; balance?: number };
      if (!res.ok) {
        onError(data.error ?? "Could not add credit to wallet");
        setBusy(false);
        return;
      }
      onSuccess(data.balance as number);
      return;
    }
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="mt-1.5 space-y-2.5">
      <div className="rounded-md border border-zinc-200 bg-zinc-50/90 p-2.5">
        <p className="mb-1.5 text-[10px] font-medium uppercase tracking-wider text-zinc-500">Card</p>
        <div className="min-h-10 rounded border border-zinc-200 bg-white px-2.5 py-1.5">
          <CardElement
            options={{
              style: {
                base: { fontSize: "16px", color: "#18181b", fontFamily: "ui-sans-serif, system-ui, sans-serif" },
                invalid: { color: "#b91c1c" },
              },
            }}
          />
        </div>
      </div>
      <div className="flex gap-2">
        <button
          type="submit"
          disabled={!stripe || !elements || busy}
          className="flex-1 rounded-lg py-2 text-sm font-semibold text-white shadow-sm transition hover:opacity-95 disabled:opacity-40"
          style={{ backgroundColor: accent }}
        >
          {busy ? "…" : `Pay S$${amountSgd.toFixed(2)} to add credit`}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-lg border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 transition hover:bg-zinc-50 disabled:opacity-40"
        >
          Back
        </button>
      </div>
    </form>
  );
}

export function GamingCreditTopUpForm({
  customerId,
  amountSgd,
  accent,
  onSuccess,
  onCancel,
  onError,
  initialClientSecret = null,
}: Props) {
  const [clientSecret, setClientSecret] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const stripePromise = useMemo(() => {
    const k = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    if (!k) return null;
    return loadStripe(k);
  }, []);

  useEffect(() => {
    setLoadErr(null);
    if (initialClientSecret) {
      setClientSecret(initialClientSecret);
      return;
    }
    setClientSecret(null);
    let live = true;
    (async () => {
      try {
        const res = await fetch("/api/credit-topup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ customerId, amountSgd, collectNewCard: true }),
        });
        const data = (await res.json()) as {
          error?: string;
          kind?: string;
          clientSecret?: string;
        };
        if (!live) return;
        if (!res.ok) {
          setLoadErr(data.error ?? "Could not start payment");
          return;
        }
        if (data.clientSecret) setClientSecret(data.clientSecret);
        else setLoadErr("No payment session returned");
      } catch (e) {
        if (!live) return;
        setLoadErr(e instanceof Error ? e.message : "Network error");
      }
    })();
    return () => {
      live = false;
    };
  }, [customerId, amountSgd, initialClientSecret]);

  if (!stripePromise) {
    return (
      <p className="text-xs text-red-600">Set Next.js public env NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY for card payment.</p>
    );
  }

  if (loadErr) {
    return <p className="text-xs text-red-600">{loadErr}</p>;
  }

  if (!clientSecret) {
    return <p className="text-xs text-zinc-500">Preparing card field…</p>;
  }

  return (
    <Elements
      key={clientSecret}
      stripe={stripePromise}
      options={{
        clientSecret,
        appearance: { theme: "stripe", variables: { colorPrimary: accent } },
      }}
    >
      <TopUpFormInner
        clientSecret={clientSecret}
        customerId={customerId}
        amountSgd={amountSgd}
        accent={accent}
        onSuccess={onSuccess}
        onCancel={onCancel}
        onError={onError}
      />
    </Elements>
  );
}
