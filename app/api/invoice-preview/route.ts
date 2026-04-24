import { NextResponse } from "next/server";
import { segmentByKey } from "@/lib/gaming-config";
import { meterIdsFromEnv } from "@/lib/meter-env";
import { STRIPE_INVOICE_PREVIEW_API_VERSION } from "@/lib/stripe-ubb-config";
import { getStripe } from "@/lib/stripe-server";
import { meterWindowEnd } from "@/lib/stripe-meter-window";
import type Stripe from "stripe";

export const runtime = "nodejs";

type LineOut = {
  description: string;
  amount: number;
  quantity: number | null;
  unit_amount: number | null;
};

function utcMonthStartTs(nowSec: number): number {
  const d = new Date(nowSec * 1000);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return Math.floor(Date.UTC(y, m, 1, 0, 0, 0) / 1000);
}

async function sumAggregatedPlayHours(
  stripe: Stripe,
  meterId: string,
  customerId: string,
  start_time: number,
  end_time: number,
): Promise<number> {
  let hours = 0;
  let starting_after: string | undefined;
  for (;;) {
    const page = await stripe.billing.meters.listEventSummaries(meterId, {
      customer: customerId,
      start_time,
      end_time,
      limit: 100,
      ...(starting_after ? { starting_after } : {}),
    });
    for (const row of page.data) {
      hours += row.aggregated_value;
    }
    if (!page.has_more) break;
    const last = page.data[page.data.length - 1];
    if (!last) break;
    starting_after = last.id;
  }
  return hours;
}

/** Build line rows from Stripe invoice preview (cadence period) — matches Dashboard upcoming invoice. */
function lineItemsFromInvoice(invoice: Stripe.Invoice): LineOut[] {
  const rows = invoice.lines?.data ?? [];
  const out: LineOut[] = [];
  for (const li of rows) {
    const amount = (li.amount ?? 0) / 100;
    const qd = (li as Stripe.InvoiceLineItem & { quantity_decimal?: string | null })
      .quantity_decimal;
    const quantity =
      qd != null && qd !== ""
        ? parseFloat(qd)
        : li.quantity != null
          ? Number(li.quantity)
          : null;
    const unit_amount =
      quantity != null && quantity > 0
        ? Math.round((amount / quantity) * 100) / 100
        : null;
    out.push({
      description: li.description ?? "Line item",
      amount,
      quantity,
      unit_amount,
    });
  }
  return out;
}

async function lineItemsFromMetersFallback(
  stripe: Stripe,
  customerId: string,
  start_time: number,
  end_time: number,
): Promise<LineOut[]> {
  const line_items: LineOut[] = [];
  const meters = meterIdsFromEnv();
  for (const { key, meterId } of meters) {
    const seg = segmentByKey(key);
    const h = await sumAggregatedPlayHours(
      stripe,
      meterId,
      customerId,
      start_time,
      end_time,
    );
    const unitCents = Math.round(seg.ratePerPlayHour * 100);
    const amountCents = Math.round(h * unitCents);
    line_items.push({
      description: seg.label,
      amount: amountCents / 100,
      quantity: h > 0 ? h : null,
      unit_amount: unitCents / 100,
    });
  }
  return line_items;
}

export async function GET(req: Request) {
  const customerId = new URL(req.url).searchParams.get("customerId");
  const cadenceId = new URL(req.url).searchParams.get("cadenceId");
  if (!customerId || !cadenceId) {
    return NextResponse.json(
      { error: "customerId and cadenceId are required" },
      { status: 400 },
    );
  }

  try {
    const stripe = getStripe();

    const invoice = (await stripe.rawRequest(
      "POST",
      "/v1/invoices/create_preview",
      {
        customer: customerId,
        billing_cadence: cadenceId,
      },
      { apiVersion: STRIPE_INVOICE_PREVIEW_API_VERSION },
    )) as Stripe.Invoice;

    const creditsRaw = invoice.total_pretax_credit_amounts ?? [];
    const credits_applied =
      creditsRaw.reduce((acc, c) => acc + (c.amount ?? 0), 0) / 100;

    const stripeLines = lineItemsFromInvoice(invoice);
    let line_items: LineOut[];

    if (stripeLines.length > 0) {
      line_items = stripeLines;
    } else {
      const now = Math.floor(Date.now() / 1000);
      const start_time = utcMonthStartTs(now);
      const end_time = meterWindowEnd(now);
      if (meterIdsFromEnv().length === 0) {
        return NextResponse.json(
          {
            error:
              "No meter IDs in env. Run npm run setup and copy NEXT_PUBLIC_STRIPE_METER_ID_* values.",
          },
          { status: 500 },
        );
      }
      line_items = await lineItemsFromMetersFallback(
        stripe,
        customerId,
        start_time,
        end_time,
      );
    }

    const subtotal = (invoice.subtotal ?? 0) / 100;
    const amount_due = (invoice.amount_due ?? 0) / 100;

    return NextResponse.json({
      line_items,
      /** Metered charges for the current service period (matches Stripe upcoming invoice). */
      total: subtotal,
      credits_applied,
      amount_due,
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
