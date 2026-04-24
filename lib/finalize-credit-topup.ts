import { notifyBillingRefresh } from "@/lib/billing-notify";
import { createCreditGrantForTopupPayment } from "@/lib/credit-grant-from-topup-payment";
import { getMeteredCreditCents } from "@/lib/metered-credit-balance";
import { getStripe } from "@/lib/stripe-server";
import type Stripe from "stripe";

type StripeT = ReturnType<typeof getStripe>;

/** Set Dashboard default payment for future one-click UBB top-ups. */
export async function saveDefaultPaymentMethodForCustomer(
  stripe: StripeT,
  customerId: string,
  paymentIntent: Stripe.PaymentIntent,
): Promise<void> {
  const pm = paymentIntent.payment_method;
  const id = typeof pm === "string" ? pm : pm?.id;
  if (!id) return;
  try {
    await stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: id },
    });
  } catch {
    /* ignore — e.g. PM already default */
  }
}

export async function createGrantRefreshBalance(
  stripe: StripeT,
  customerId: string,
  paymentIntent: Stripe.PaymentIntent,
) {
  const grant = await createCreditGrantForTopupPayment(stripe, paymentIntent);
  const balanceCents = await getMeteredCreditCents(stripe, customerId);
  notifyBillingRefresh();
  return { grant, balance: balanceCents / 100 };
}
