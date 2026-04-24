import type Stripe from "stripe";

const TOPUP_METADATA_KEY = "ubb_purpose";
const TOPUP_METADATA_VAL = "gaming_topup";

export function isGamingTopupPaymentIntent(pi: Stripe.PaymentIntent): boolean {
  return pi.metadata?.[TOPUP_METADATA_KEY] === TOPUP_METADATA_VAL;
}

/**
 * Idempotent: same PaymentIntent always maps to the same credit grant (Stripe idempotency key on create).
 * Call from webhook and/or the confirm API after a successful card payment.
 */
export async function createCreditGrantForTopupPayment(
  stripe: Stripe,
  pi: Stripe.PaymentIntent,
): Promise<Stripe.Billing.CreditGrant> {
  if (pi.status !== "succeeded") {
    throw new Error("Payment has not succeeded yet");
  }
  if (!isGamingTopupPaymentIntent(pi)) {
    throw new Error("Not a gaming top-up payment intent");
  }
  const customer = typeof pi.customer === "string" ? pi.customer : pi.customer?.id;
  if (!customer) {
    throw new Error("PaymentIntent is missing a customer");
  }
  const amountCents =
    typeof pi.amount_received === "number" && pi.amount_received > 0
      ? pi.amount_received
      : (pi.amount ?? 0);
  if (amountCents < 1) {
    throw new Error("Invalid top-up amount");
  }

  return await stripe.billing.creditGrants.create(
    {
      customer,
      name: `Gaming UBB top-up (S$${(amountCents / 100).toFixed(2)} paid)`,
      category: "paid",
      amount: {
        type: "monetary",
        monetary: { currency: (pi.currency as "sgd") || "sgd", value: amountCents },
      },
      applicability_config: {
        scope: { price_type: "metered" },
      },
      metadata: {
        source_payment_intent: pi.id,
      },
    },
    { idempotencyKey: `ubb_gaming_topup_grant_${pi.id}` },
  );
}

export { TOPUP_METADATA_KEY, TOPUP_METADATA_VAL };
