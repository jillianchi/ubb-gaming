import { PLAY_SEGMENTS, type PlaySegmentKey } from "@/lib/gaming-config";

/** Env key used by setup + APIs (same as legacy metered prices demo). */
export function meterIdEnvName(key: PlaySegmentKey): string {
  return `NEXT_PUBLIC_STRIPE_METER_ID_${key.toUpperCase()}`;
}

export function meterIdsFromEnv(): Array<{ key: PlaySegmentKey; meterId: string }> {
  const out: Array<{ key: PlaySegmentKey; meterId: string }> = [];
  for (const seg of PLAY_SEGMENTS) {
    const v = process.env[meterIdEnvName(seg.key)];
    if (v) out.push({ key: seg.key, meterId: v });
  }
  return out;
}
