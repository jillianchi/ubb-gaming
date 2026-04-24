import { NextResponse } from "next/server";
import { getCadencePreviewSubtotalCents } from "@/lib/cadence-invoice-preview";
import { getMeteredCreditCents } from "@/lib/metered-credit-balance";
import { getTotalNonVoidMeteredCreditIssuedCents } from "@/lib/metered-credit-issued-cents";
import { getStripe } from "@/lib/stripe-server";

export const runtime = "nodejs";

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const customerId = searchParams.get("customerId");
  const cadenceId = searchParams.get("cadenceId");

  if (!customerId) {
    return NextResponse.json({ error: "customerId is required" }, { status: 400 });
  }

  try {
    const stripe = getStripe();
    const cents = await getMeteredCreditCents(stripe, customerId);
    const base = {
      balance: cents / 100,
      currency: "sgd" as const,
    };

    if (cadenceId) {
      const [subCents, poolCents] = await Promise.all([
        getCadencePreviewSubtotalCents(customerId, cadenceId),
        getTotalNonVoidMeteredCreditIssuedCents(stripe, customerId),
      ]);
      return NextResponse.json({
        ...base,
        cadence_subtotal_sgd: subCents / 100,
        /** Sum of non-void metered credit grants (prepaid cap for the play gate). */
        prepaid_pool_sgd: poolCents / 100,
      });
    }

    return NextResponse.json(base);
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
