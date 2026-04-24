import { NextResponse } from "next/server";
import { createGrantRefreshBalance } from "@/lib/finalize-credit-topup";
import { TOPUP_METADATA_KEY, TOPUP_METADATA_VAL } from "@/lib/credit-grant-from-topup-payment";
import { getStripe } from "@/lib/stripe-server";
import type Stripe from "stripe";

export const runtime = "nodejs";

const MIN_SGD = 0.5;
const MAX_SGD = 500;

function topupMetadata(amountSgd: number) {
  return {
    [TOPUP_METADATA_KEY]: TOPUP_METADATA_VAL,
    amount_sgd: String(amountSgd),
  } as const;
}

function defaultPaymentMethodId(
  c: Stripe.Response<Stripe.Customer | Stripe.DeletedCustomer>,
): string | null {
  if (c.deleted) return null;
  const dpm = c.invoice_settings?.default_payment_method;
  if (typeof dpm === "string") return dpm;
  if (dpm && typeof dpm === "object" && "id" in dpm) return dpm.id;
  return null;
}

/**
 * Returns whether the customer has a default card for one-click UBB top-ups, plus a short label.
 */
export async function GET(req: Request) {
  const customerId = new URL(req.url).searchParams.get("customerId");
  if (!customerId) {
    return NextResponse.json({ error: "customerId is required" }, { status: 400 });
  }
  try {
    const stripe = getStripe();
    const c = (await stripe.customers.retrieve(customerId, {
      expand: ["invoice_settings.default_payment_method"],
    })) as Stripe.Response<Stripe.Customer | Stripe.DeletedCustomer>;
    const hasDefaultPaymentMethod = defaultPaymentMethodId(c) != null;
    const pm = c.deleted
      ? null
      : (c.invoice_settings?.default_payment_method as Stripe.PaymentMethod | null | string);
    let label: string | null = null;
    if (pm && typeof pm === "object" && pm.type === "card" && pm.card) {
      label = `${pm.card.brand} ···· ${pm.card.last4}`;
    }
    return NextResponse.json({ hasDefaultPaymentMethod, cardLabel: label });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * - With a saved default payment method: create + confirm a PaymentIntent server-side (one click).
 * - Otherwise: return a `clientSecret` for the Payment Element. First successful pay saves the
 *   default PM in `POST /api/credit-topup-confirm`.
 * - `collectNewCard: true` skips the one-click path so the customer can add/replace a card.
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      customerId?: string;
      amountSgd?: number;
      /** If true, always return a fresh Payment Element session (e.g. replace card). */
      collectNewCard?: boolean;
    };
    const { customerId, amountSgd, collectNewCard } = body;

    if (!customerId) {
      return NextResponse.json({ error: "customerId is required" }, { status: 400 });
    }
    if (amountSgd == null || Number.isNaN(amountSgd)) {
      return NextResponse.json({ error: "amountSgd is required" }, { status: 400 });
    }

    if (amountSgd < MIN_SGD || amountSgd > MAX_SGD) {
      return NextResponse.json(
        { error: `amountSgd must be between ${MIN_SGD} and ${MAX_SGD}` },
        { status: 400 },
      );
    }

    const cents = Math.round(amountSgd * 100);
    if (cents < 1) {
      return NextResponse.json({ error: "Amount too small" }, { status: 400 });
    }

    const stripe = getStripe();
    const metadata = topupMetadata(amountSgd);
    const description = `Gaming UBB credit top-up (S$${amountSgd.toFixed(2)})`;

    if (!collectNewCard) {
      const c = (await stripe.customers.retrieve(customerId, {
        expand: ["invoice_settings.default_payment_method"],
      })) as Stripe.Response<Stripe.Customer | Stripe.DeletedCustomer>;
      const pmId = c.deleted ? null : defaultPaymentMethodId(c);

      if (pmId) {
        const pi = await stripe.paymentIntents.create({
          amount: cents,
          currency: "sgd",
          customer: customerId,
          /** Keep one-click intents card-only so they never inherit Dashboard dynamic / redirect APMs. */
          payment_method_types: ["card"],
          payment_method: pmId,
          off_session: false,
          confirm: true,
          metadata: { ...metadata },
          description,
        });

        if (pi.status === "succeeded") {
          const piFull = await stripe.paymentIntents.retrieve(pi.id);
          const { balance, grant } = await createGrantRefreshBalance(
            stripe,
            customerId,
            piFull,
          );
          return NextResponse.json({
            kind: "charged" as const,
            paymentIntentId: pi.id,
            grant_id: grant.id,
            balance,
          });
        }
        if (pi.status === "requires_action" && pi.client_secret) {
          return NextResponse.json({
            kind: "action_required" as const,
            clientSecret: pi.client_secret,
            paymentIntentId: pi.id,
          });
        }
        return NextResponse.json(
          { error: pi.last_payment_error?.message ?? "Payment was not successful" },
          { status: 402 },
        );
      }
    }

    /**
     * `payment_method_types: ['card']` only — no automatic_payment_methods / no Dashboard
     * “dynamic” redirect methods (Link, etc.). The client uses CardElement + `confirmCardPayment`
     * so the flow stays card-only and does not require PaymentElement’s APM/return_url behavior.
     */
    const paymentIntent = await stripe.paymentIntents.create({
      amount: cents,
      currency: "sgd",
      customer: customerId,
      payment_method_types: ["card"],
      setup_future_usage: "off_session",
      metadata: { ...metadata },
      description,
    });

    if (!paymentIntent.client_secret) {
      return NextResponse.json(
        { error: "Could not start payment (missing client secret)" },
        { status: 500 },
      );
    }

    return NextResponse.json({
      kind: "need_card" as const,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
