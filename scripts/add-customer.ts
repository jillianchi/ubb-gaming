/**
 * Add another gaming UBB player: new Stripe Customer + billing profile + cadence + subscribe
 * to an **existing** pricing plan from a prior `npm run setup`.
 *
 * Run: npm run add-customer
 *
 * Required in .env.local:
 *   STRIPE_SECRET_KEY
 *   NEXT_PUBLIC_STRIPE_PRICING_PLAN_ID   (or STRIPE_PRICING_PLAN_ID) — from first setup output
 *
 * Optional (defaults shown):
 *   PLAYER_NAME=Jane Chen
 *   PLAYER_EMAIL=jane.ubb.demo@example.com
 *   GAMERTAG=PixelJane
 */
import { config as loadEnv } from "dotenv";
import { resolve } from "node:path";
import Stripe from "stripe";
import { STRIPE_UBB_PREVIEW } from "../lib/stripe-ubb-config";
import { stripeV2Get, stripeV2Post } from "../lib/stripe-v2-json";

loadEnv({ path: resolve(process.cwd(), ".env") });
loadEnv({ path: resolve(process.cwd(), ".env.local"), override: true });

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing ${name} in .env.local or .env`);
  return v;
}

function pricingPlanIdFromEnv(): string {
  const a = process.env.NEXT_PUBLIC_STRIPE_PRICING_PLAN_ID;
  const b = process.env.STRIPE_PRICING_PLAN_ID;
  if (a) return a;
  if (b) return b;
  throw new Error(
    "Set NEXT_PUBLIC_STRIPE_PRICING_PLAN_ID (or STRIPE_PRICING_PLAN_ID) to the plan id from npm run setup.",
  );
}

async function main() {
  const stripe = new Stripe(requireEnv("STRIPE_SECRET_KEY"), { typescript: true });
  const planId = pricingPlanIdFromEnv();

  const playerName = process.env.PLAYER_NAME ?? "Jane Chen";
  const playerEmail = process.env.PLAYER_EMAIL ?? "jane.ubb.demo@example.com";
  const gamertag = process.env.GAMERTAG ?? "PixelJane";

  console.log(`Using Stripe-Version ${STRIPE_UBB_PREVIEW} for /v2 billing resources.\n`);
  console.log(`Pricing plan: ${planId}`);

  const planLive = (await stripeV2Get<Record<string, unknown>>(
    stripe,
    `/v2/billing/pricing_plans/${planId}`,
  )) as { live_version?: string };
  const pricingPlanVersion = planLive.live_version;
  if (!pricingPlanVersion) {
    throw new Error(
      "Could not read pricing plan live_version. Check the plan id and that the plan is activated.",
    );
  }
  console.log(`Pricing plan live version: ${pricingPlanVersion}\n`);

  const customer = await stripe.customers.create({
    name: playerName,
    metadata: { gamertag },
    email: playerEmail,
  });
  console.log(`Customer: ${customer.id} (${playerName} · @${gamertag})`);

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
              pricing_plan: planId,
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
  console.log("Committed billing intent (send_invoice — no PaymentIntent).\n");

  console.log("--- Point the app at this player (replace in .env.local, then restart npm run dev) ---\n");
  console.log(`NEXT_PUBLIC_STRIPE_CUSTOMER_ID=${customer.id}`);
  console.log(`NEXT_PUBLIC_STRIPE_BILLING_CADENCE_ID=${cadence.id}`);
  console.log("\n(Meter IDs and NEXT_PUBLIC_STRIPE_PRICING_PLAN_ID stay the same as your existing setup.)\n");
  console.log(
    `Optional: set labels in the UI — metadata gamertag=${gamertag}, name=${playerName}\n`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
