/** Game mode × time for UBB demo — rates are SGD per play-hour (Stripe prices use cents). */

export type GameMode = "ranked" | "social";
export type TimeOfDay = "peak" | "off_peak";

export type PlaySegmentKey =
  | "ranked_peak"
  | "ranked_off_peak"
  | "social_peak"
  | "social_off_peak";

export type PlaySegment = {
  key: PlaySegmentKey;
  label: string;
  /** Stripe meter `event_name` (must be unique per meter in the account). */
  stripeEventName: string;
  gameMode: GameMode;
  timeOfDay: TimeOfDay;
  /** SGD per billable play-hour (meter payload uses hours). */
  ratePerPlayHour: number;
};

export const PLAY_SEGMENTS: PlaySegment[] = [
  {
    key: "ranked_peak",
    label: "Ranked (peak hours)",
    stripeEventName: "game_usage_ranked_peak",
    gameMode: "ranked",
    timeOfDay: "peak",
    ratePerPlayHour: 0.5,
  },
  {
    key: "ranked_off_peak",
    label: "Ranked (off-peak)",
    stripeEventName: "game_usage_ranked_off_peak",
    gameMode: "ranked",
    timeOfDay: "off_peak",
    ratePerPlayHour: 0.3,
  },
  {
    key: "social_peak",
    label: "Social play (peak hours)",
    stripeEventName: "game_usage_social_peak",
    gameMode: "social",
    timeOfDay: "peak",
    ratePerPlayHour: 0.2,
  },
  {
    key: "social_off_peak",
    label: "Social play (off-peak)",
    stripeEventName: "game_usage_social_off_peak",
    gameMode: "social",
    timeOfDay: "off_peak",
    ratePerPlayHour: 0.1,
  },
];

/** Each sim tick reports this many billable play-hours (compressed for the demo; keeps rounding aligned with rates). */
export const PLAY_TICK_HOURS = 0.5;

export function segmentByKey(key: PlaySegmentKey): PlaySegment {
  const s = PLAY_SEGMENTS.find((p) => p.key === key);
  if (!s) throw new Error(`Unknown play segment: ${key}`);
  return s;
}

export function chargeForPlayHours(key: PlaySegmentKey, hours: number): number {
  const s = segmentByKey(key);
  return Math.round(hours * s.ratePerPlayHour * 100) / 100;
}
