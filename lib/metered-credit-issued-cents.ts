import type Stripe from "stripe";

/**
 * Total metered-credit SGD the customer is allowed to have issued (non-voided grants), in **cents**.
 * We sum grant `amount` — when Stripe has not yet reduced the wallet line as usage accrues, the play route
 * still enforces: `subtotal + next_tick` must not exceed this cap by comparing to invoice preview
 * (see /api/play).
 */
export async function getTotalNonVoidMeteredCreditIssuedCents(
  stripe: Stripe,
  customerId: string,
): Promise<number> {
  let total = 0;
  let starting_after: string | undefined;
  for (;;) {
    const page = await stripe.billing.creditGrants.list({
      customer: customerId,
      limit: 100,
      ...(starting_after ? { starting_after } : {}),
    });
    for (const g of page.data) {
      if (g.voided_at != null) continue;
      const sc = g.applicability_config?.scope;
      if (sc == null || !("price_type" in sc) || (sc as { price_type?: string }).price_type !== "metered") {
        continue;
      }
      const a = g.amount;
      if (a?.type === "monetary" && typeof a.monetary?.value === "number") {
        total += a.monetary.value;
      }
    }
    if (!page.has_more) break;
    const last = page.data[page.data.length - 1];
    if (!last) break;
    starting_after = last.id;
  }
  return total;
}
