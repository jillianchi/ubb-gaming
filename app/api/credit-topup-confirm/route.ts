import { NextResponse } from "next/server";
import { createGrantRefreshBalance, saveDefaultPaymentMethodForCustomer } from "@/lib/finalize-credit-topup";
import { getStripe } from "@/lib/stripe-server";

export const runtime = "nodejs";

/**
 * After the browser confirms a PaymentIntent, call this to create the credit grant
 * (idempotent; safe if the webhook already ran). Use when webhooks are not wired locally.
 */
export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      customerId?: string;
      paymentIntentId?: string;
    };
    const { customerId, paymentIntentId } = body;

    if (!customerId) {
      return NextResponse.json({ error: "customerId is required" }, { status: 400 });
    }
    if (!paymentIntentId) {
      return NextResponse.json({ error: "paymentIntentId is required" }, { status: 400 });
    }

    const stripe = getStripe();
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (pi.status !== "succeeded") {
      return NextResponse.json(
        { error: "Payment is not complete yet. Try again in a moment." },
        { status: 400 },
      );
    }
    const piCustomer = typeof pi.customer === "string" ? pi.customer : pi.customer?.id;
    if (piCustomer !== customerId) {
      return NextResponse.json(
        { error: "This payment does not match the selected customer" },
        { status: 400 },
      );
    }

    const { balance, grant } = await createGrantRefreshBalance(stripe, customerId, pi);
    await saveDefaultPaymentMethodForCustomer(stripe, customerId, pi);

    return NextResponse.json({
      success: true,
      grant_id: grant.id,
      balance,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
