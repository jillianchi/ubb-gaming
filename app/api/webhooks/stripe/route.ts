import { NextResponse } from "next/server";
import type Stripe from "stripe";
import { notifyBillingRefresh } from "@/lib/billing-notify";
import { createCreditGrantForTopupPayment, isGamingTopupPaymentIntent } from "@/lib/credit-grant-from-topup-payment";
import { getStripe } from "@/lib/stripe-server";

export const runtime = "nodejs";

/** Credit grant changes from Dashboard or other Stripe surfaces → push refresh to connected UIs. */
const REFRESH_ON = new Set<string>(["billing.credit_grant.created", "billing.credit_grant.updated"]);

export async function POST(request: Request) {
  const whSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!whSecret) {
    return NextResponse.json(
      { error: "STRIPE_WEBHOOK_SECRET is not set. Add it to use webhooks, or rely on polling + SSE from this app’s own API routes." },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  const sig = request.headers.get("stripe-signature");
  if (!sig) {
    return NextResponse.json({ error: "Missing Stripe-Signature header" }, { status: 400 });
  }

  const stripe = getStripe();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, sig, whSecret);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return NextResponse.json({ error: `Webhook signature verification failed: ${message}` }, { status: 400 });
  }

  if (event.type === "payment_intent.succeeded") {
    const raw = event.data.object as Stripe.PaymentIntent;
    if (isGamingTopupPaymentIntent(raw)) {
      const pi = await stripe.paymentIntents.retrieve(raw.id);
      try {
        await createCreditGrantForTopupPayment(stripe, pi);
      } catch (e) {
        console.error("credit grant for top-up payment", e);
      }
      notifyBillingRefresh();
    }
  }

  if (REFRESH_ON.has(event.type)) {
    notifyBillingRefresh();
  }

  return NextResponse.json({ received: true });
}
