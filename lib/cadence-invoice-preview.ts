import type Stripe from "stripe";
import { getStripe } from "@/lib/stripe-server";
import { STRIPE_INVOICE_PREVIEW_API_VERSION } from "@/lib/stripe-ubb-config";

/** Upcoming-invoice subtotal in cents (cadence) — matches Dashboard preview. */
export async function getCadencePreviewSubtotalCents(
  customerId: string,
  cadenceId: string,
): Promise<number> {
  const stripe = getStripe();
  const invoice = (await stripe.rawRequest("POST", "/v1/invoices/create_preview", {
    customer: customerId,
    billing_cadence: cadenceId,
  }, { apiVersion: STRIPE_INVOICE_PREVIEW_API_VERSION })) as Stripe.Invoice;
  return invoice.subtotal ?? 0;
}
