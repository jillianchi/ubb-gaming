/**
 * Stripe advanced UBB — pricing plans + rate card + meters + cadence.
 * Run: npm run setup
 *
 * Requires pricing-plan private preview on the account (sandbox or eligible test).
 * Docs: https://docs.stripe.com/billing/subscriptions/usage-based/pricing-plans
 */
import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";
import Stripe from "stripe";
import { PLAY_SEGMENTS, type PlaySegment } from "../lib/gaming-config";
import { meterIdEnvName } from "../lib/meter-env";
import { STRIPE_UBB_PREVIEW } from "../lib/stripe-ubb-config";
import { stripeV2Get, stripeV2Post } from "../lib/stripe-v2-json";

loadEnv({ path: resolve(process.cwd(), ".env") });
loadEnv({ path: resolve(process.cwd(), ".env.local"), override: true });

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env.local or .env`);
  return v;
}

async function createPlayMeter(
  stripe: Stripe,
  segment: PlaySegment,
): Promise<Stripe.Billing.Meter> {
  return stripe.billing.meters.create({
    display_name: `Gaming UBB — ${segment.label}`,
    event_name: segment.stripeEventName,
    default_aggregation: { formula: "sum" },
    customer_mapping: {
      type: "by_id",
      event_payload_key: "stripe_customer_id",
    },
    value_settings: { event_payload_key: "value" },
  });
}

/** One active meter per `event_name` per account — reuse if a prior setup (or classic demo) already created it. */
async function findActiveMeterByEventName(
  stripe: Stripe,
  eventName: string,
): Promise<Stripe.Billing.Meter | null> {
  let starting_after: string | undefined;
  for (;;) {
    const page = await stripe.billing.meters.list({
      limit: 100,
      status: "active",
      ...(starting_after ? { starting_after } : {}),
    });
    const found = page.data.find((m) => m.event_name === eventName);
    if (found) return found;
    if (!page.has_more) break;
    const last = page.data[page.data.length - 1];
    if (!last) break;
    starting_after = last.id;
  }
  return null;
}

async function getOrCreatePlayMeter(
  stripe: Stripe,
  segment: PlaySegment,
): Promise<Stripe.Billing.Meter> {
  const existing = await findActiveMeterByEventName(stripe, segment.stripeEventName);
  if (existing) {
    console.log(`Meter ${segment.key}: ${existing.id} (event_name=${existing.event_name}) [existing]`);
    return existing;
  }
  const meter = await createPlayMeter(stripe, segment);
  console.log(`Meter ${segment.key}: ${meter.id} (event_name=${meter.event_name}) [created]`);
  return meter;
}

async function main() {
  const stripe = new Stripe(requireEnv("STRIPE_SECRET_KEY"), { typescript: true });

  console.log(`Using Stripe-Version ${STRIPE_UBB_PREVIEW} for /v2 billing resources.\n`);

  let plan: { id: string };
  try {
    plan = (await stripeV2Post<Record<string, unknown>>(stripe, "/v2/billing/pricing_plans", {
      display_name: "Gaming UBB (Advanced)",
      currency: "sgd",
      tax_behavior: "exclusive",
      metadata: { demo: "gaming_ubb_pricing_plan" },
    })) as { id: string };
  } catch (e) {
    const err = e as { message?: string; raw?: { message?: string; request_log_url?: string } };
    const msg = err.raw?.message ?? err.message ?? "";
    console.error("\nFailed to create pricing plan (first /v2 billing call).");
    if (msg.includes(".preview Stripe-Version") || msg.includes("preview feature")) {
      console.error(
        "Stripe is asking for a .preview Stripe-Version on this request. Set STRIPE_UBB_PREVIEW_API_VERSION to a value like 2026-03-25.preview (default in lib/stripe-ubb-config.ts).",
      );
    }
    if (msg.includes("cannot be found") || msg.includes("not found")) {
      console.error(
        "If you still see 404: pricing-plan /v2 routes may require a Sandbox or an account with pricing-plans preview access.",
      );
    }
    if (err.raw?.request_log_url) console.error(`Request log: ${err.raw.request_log_url}`);
    throw e;
  }
  console.log(`Pricing plan: ${plan.id}`);

  const rateCard = (await stripeV2Post<Record<string, unknown>>(stripe, "/v2/billing/rate_cards", {
    display_name: "Play time by game mode (all segments)",
    service_interval: "month",
    service_interval_count: 1,
    currency: "sgd",
    tax_behavior: "exclusive",
  })) as { id: string };
  console.log(`Rate card: ${rateCard.id}`);

  const meters: Stripe.Billing.Meter[] = [];
  for (const segment of PLAY_SEGMENTS) {
    meters.push(await getOrCreatePlayMeter(stripe, segment));
  }

  /** `lookup_key` is unique per account. Each `npm run setup` creates a new rate card, so we key by rate card
   *  to avoid `lookup_key_already_used` on repeat runs (meters are still reused by `event_name`). */
  const meteredItemIds: string[] = [];
  for (let i = 0; i < PLAY_SEGMENTS.length; i++) {
    const segment = PLAY_SEGMENTS[i]!;
    const meter = meters[i]!;
    const lookupKey = `ubb_gaming_${segment.key}_${rateCard.id}`.replace(/[^a-zA-Z0-9_]/g, "_");
    const mi = (await stripeV2Post<Record<string, unknown>>(stripe, "/v2/billing/metered_items", {
      display_name: segment.label,
      meter: meter.id,
      lookup_key: lookupKey,
    })) as { id: string };
    meteredItemIds.push(mi.id);
    console.log(`Metered item ${segment.key}: ${mi.id} (lookup_key=${lookupKey})`);

    const unitAmount = String(Math.round(segment.ratePerPlayHour * 100));
    await stripeV2Post(stripe, `/v2/billing/rate_cards/${rateCard.id}/rates`, {
      metered_item: mi.id,
      unit_amount: unitAmount,
    });
    console.log(`  Rate attached: ${unitAmount}¢ SGD / h`);
  }

  const rcFull = (await stripeV2Get<Record<string, unknown>>(
    stripe,
    `/v2/billing/rate_cards/${rateCard.id}`,
  )) as { latest_version?: string; live_version?: string };
  const rateCardVersion = rcFull.latest_version ?? rcFull.live_version;
  if (!rateCardVersion) {
    throw new Error("Could not read rate_card version after attaching rates");
  }
  console.log(`Rate card version: ${rateCardVersion}`);

  await stripeV2Post(stripe, `/v2/billing/pricing_plans/${plan.id}/components`, {
    type: "rate_card",
    rate_card: {
      id: rateCard.id,
      version: rateCardVersion,
    },
    metadata: { component: "gaming_play_rates" },
  });
  console.log("Attached rate card to pricing plan.");

  await stripeV2Post(stripe, `/v2/billing/pricing_plans/${plan.id}`, {
    live_version: "latest",
  });
  const planLive = (await stripeV2Get<Record<string, unknown>>(
    stripe,
    `/v2/billing/pricing_plans/${plan.id}`,
  )) as { live_version?: string };
  const pricingPlanVersion = planLive.live_version;
  if (!pricingPlanVersion) {
    throw new Error("Could not read pricing plan live_version after activation");
  }
  console.log(`Pricing plan live version: ${pricingPlanVersion}`);

  const customer = await stripe.customers.create({
    name: "Gamer Tan",
    metadata: { gamertag: "gamer123" },
    email: "gamer@example.com",
  });
  console.log(`Customer: ${customer.id}`);

  const billingProfile = (await stripeV2Post<Record<string, unknown>>(
    stripe,
    "/v2/billing/profiles",
    { customer: customer.id },
  )) as { id: string };
  console.log(`Billing profile: ${billingProfile.id}`);

  const collectionSetting = (await stripeV2Post<Record<string, unknown>>(
    stripe,
    "/v2/billing/collection_settings",
    {
      collection_method: "send_invoice",
      display_name: "Gaming UBB demo — invoice collection",
    },
  )) as { id: string; live_version?: string };
  console.log(`Collection setting: ${collectionSetting.id}`);

  const cadenceBody: Record<string, unknown> = {
    payer: { billing_profile: billingProfile.id },
    billing_cycle: {
      type: "month",
      interval_count: 1,
      month: { day_of_month: 1 },
    },
    settings: {
      collection: {
        id: collectionSetting.id,
        ...(collectionSetting.live_version
          ? { version: collectionSetting.live_version }
          : {}),
      },
    },
  };

  const cadence = (await stripeV2Post<Record<string, unknown>>(
    stripe,
    "/v2/billing/cadences",
    cadenceBody,
  )) as { id: string };
  console.log(`Cadence: ${cadence.id}`);

  const billingIntent = (await stripeV2Post<Record<string, unknown>>(
    stripe,
    "/v2/billing/intents",
    {
      currency: "sgd",
      cadence: cadence.id,
      actions: [
        {
          type: "subscribe",
          subscribe: {
            type: "pricing_plan_subscription_details",
            pricing_plan_subscription_details: {
              pricing_plan: plan.id,
              pricing_plan_version: pricingPlanVersion,
            },
          },
        },
      ],
    },
  )) as { id: string };
  console.log(`Billing intent: ${billingIntent.id}`);

  await stripeV2Post(stripe, `/v2/billing/intents/${billingIntent.id}/reserve`, {});
  console.log("Reserved billing intent.");

  await stripeV2Post(stripe, `/v2/billing/intents/${billingIntent.id}/commit`, {});
  console.log("Committed billing intent (send_invoice — no PaymentIntent).");

  console.log("\n--- Add to .env.local (copy values) ---\n");
  console.log(`STRIPE_SECRET_KEY=${process.env.STRIPE_SECRET_KEY}`);
  console.log(
    `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=${process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "pk_test_..."}`,
  );
  console.log(`STRIPE_UBB_PREVIEW_API_VERSION=${STRIPE_UBB_PREVIEW}`);
  console.log(`NEXT_PUBLIC_STRIPE_CUSTOMER_ID=${customer.id}`);
  console.log(`NEXT_PUBLIC_STRIPE_BILLING_CADENCE_ID=${cadence.id}`);
  console.log(`NEXT_PUBLIC_STRIPE_PRICING_PLAN_ID=${plan.id}`);
  for (let i = 0; i < PLAY_SEGMENTS.length; i++) {
    const seg = PLAY_SEGMENTS[i]!;
    console.log(`${meterIdEnvName(seg.key)}=${meters[i]!.id}`);
  }
  console.log("\n--- End .env.local ---\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
