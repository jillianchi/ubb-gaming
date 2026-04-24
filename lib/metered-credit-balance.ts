import type Stripe from "stripe";

function creditGrantIdFromEnv(): string | undefined {
  return (
    process.env.NEXT_PUBLIC_STRIPE_CREDIT_GRANT_ID ||
    process.env.STRIPE_CREDIT_GRANT_ID ||
    undefined
  );
}

/** Available metered credit in **cents** (SGD), matching `/api/balance` logic. */
export async function getMeteredCreditCents(
  stripe: Stripe,
  customerId: string,
): Promise<number> {
  const grantId = creditGrantIdFromEnv();
  const summary = await stripe.billing.creditBalanceSummaries.retrieve({
    customer: customerId,
    filter: grantId
      ? { type: "credit_grant", credit_grant: grantId }
      : {
          type: "applicability_scope",
          applicability_scope: { price_type: "metered" },
        },
  });
  let cents = 0;
  for (const b of summary.balances) {
    const v = b.available_balance?.monetary?.value;
    if (typeof v === "number") cents += v;
  }
  return cents;
}
