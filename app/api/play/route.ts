import { NextResponse } from "next/server";
import { getCadencePreviewSubtotalCents } from "@/lib/cadence-invoice-preview";
import {
  chargeForPlayHours,
  PLAY_SEGMENTS,
  type PlaySegmentKey,
} from "@/lib/gaming-config";
import { getTotalNonVoidMeteredCreditIssuedCents } from "@/lib/metered-credit-issued-cents";
import { STRIPE_UBB_PREVIEW } from "@/lib/stripe-ubb-config";
import { getStripe } from "@/lib/stripe-server";

export const runtime = "nodejs";

function resolveSegment(
  gameMode: string,
  timeOfDay: string,
): { key: PlaySegmentKey; eventName: string } | null {
  const gm = gameMode.toLowerCase();
  const td = timeOfDay.toLowerCase().replace("-", "_");
  const seg = PLAY_SEGMENTS.find(
    (s) => s.gameMode === gm && s.timeOfDay === td,
  );
  if (!seg) return null;
  return { key: seg.key, eventName: seg.stripeEventName };
}

export async function POST(req: Request) {
  try {
    const body = (await req.json()) as {
      customerId?: string;
      gameMode?: string;
      timeOfDay?: string;
      playHours?: number;
    };

    const { customerId, cadenceId, gameMode, timeOfDay, playHours } = body as {
      customerId?: string;
      cadenceId?: string;
      gameMode?: string;
      timeOfDay?: string;
      playHours?: number;
    };
    if (!customerId || !cadenceId || !gameMode || !timeOfDay || playHours == null) {
      return NextResponse.json(
        {
          error:
            "customerId, cadenceId, gameMode, timeOfDay, and playHours are required",
        },
        { status: 400 },
      );
    }

    const resolved = resolveSegment(gameMode, timeOfDay);
    if (!resolved) {
      return NextResponse.json(
        {
          error:
            "Unknown gameMode/timeOfDay combination. Use gameMode ranked|social and timeOfDay peak|off_peak",
        },
        { status: 400 },
      );
    }

    const stripe = getStripe();
    const charge_estimate = chargeForPlayHours(resolved.key, playHours);
    const needCents = Math.round(charge_estimate * 100);
    /**
     * Credit-balance "available" in the API may not move down tick-by-tick with metered usage, so
     * we cap play against: (unbilled metered subtotal from preview) + (this tick) ≤ (total SGD from
     * non-void metered credit grants). That matches the cadence preview (no surprise balance due
     * from usage beyond what you prepaid in credits for this demo).
     */
    const [subtotalCents, poolCents] = await Promise.all([
      getCadencePreviewSubtotalCents(customerId, cadenceId),
      getTotalNonVoidMeteredCreditIssuedCents(stripe, customerId),
    ]);
    if (subtotalCents + needCents > poolCents) {
      return NextResponse.json(
        {
          error:
            "Insufficient prepaid credit for this play tick. Current usage would exceed the credit you have on file for metered play—add credit or use a lower rate (mode / time band).",
          code: "insufficient_credit",
        },
        { status: 402 },
      );
    }

    await stripe.v2.billing.meterEvents.create(
      {
        event_name: resolved.eventName,
        identifier: crypto.randomUUID(),
        payload: {
          value: String(playHours),
          stripe_customer_id: customerId,
          game_mode: String(gameMode),
          time_of_day: String(timeOfDay),
        },
      },
      { apiVersion: STRIPE_UBB_PREVIEW },
    );

    return NextResponse.json({ success: true, charge_estimate });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Unknown error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
