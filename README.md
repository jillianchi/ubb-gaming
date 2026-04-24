# UBB gaming demo

A small **Next.js** app that simulates **usage-based play time** (game mode × peak/off-peak, metered **play hours**) and wires it to **Stripe advanced usage-based billing**: **pricing plans**, **meter events**, **billing cadence**, **credit grants** (top-ups), and **invoice preview** for the cadence.

Use a Stripe account with **[pricing plans / advanced UBB](https://docs.stripe.com/billing/subscriptions/usage-based/pricing-plans)** enabled (sandbox recommended for `/v2` flows).

## Setup

1. **Environment**

   Create `.env.local` in the project root:

   ```bash
   STRIPE_SECRET_KEY=sk_test_...
   NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...
   ```

2. **Provision Stripe objects** (pricing plan, meters, cadence, demo customer, etc.):

   ```bash
   npm install
   npm run setup
   ```

   Append the printed values to `.env.local` (customer IDs, cadence ID, meter IDs, and related keys). **`npm run setup`** reuses existing meters by `event_name` when possible so repeat runs don’t fail.

3. **Run the app**

   ```bash
   npm run dev
   ```

   Restart the dev server after changing any **`NEXT_PUBLIC_*`** variable (those are baked into the client bundle at build time).

## Optional

- **`STRIPE_WEBHOOK_SECRET`** — for `POST /api/webhooks/stripe` (e.g. credit grant changes from the Dashboard). For local testing, use the [Stripe CLI](https://docs.stripe.com/stripe-cli) to forward events.
- **Preview API versions** — defaults live in `lib/stripe-ubb-config.ts` (pricing-plan and invoice preview calls often need a **`.preview`** Stripe-Version).

## Repo layout (high level)

- **`app/`** — UI (`gaming-demo-client.tsx`) and **`app/api/*`** routes (balance, `POST /api/play` for metered play, invoice preview, credits, webhooks, billing SSE).
- **`lib/`** — Stripe server helpers, game-mode segment config (`gaming-config.ts`), meter window helpers.
- **`scripts/setup.ts`** — one-shot Stripe provisioning; **`scripts/add-customer.ts`** — extra players if needed.

## Migrating from the prior ERP build

Meters and customer-facing labels now use `game_usage_*` event names and `NEXT_PUBLIC_STRIPE_METER_ID_RANKED_PEAK` (etc.). Re-run **`npm run setup`** and replace meter IDs in `.env.local` if you were on the road-pricing version.
