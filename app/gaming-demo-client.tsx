"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { loadStripe } from "@stripe/stripe-js";
import { chargeForPlayHours, PLAY_TICK_HOURS, type PlaySegmentKey } from "@/lib/gaming-config";
import { GamingCreditTopUpForm } from "./gaming-credit-topup-form";

/** Stripe brand purple */
const ACCENT = "#635BFF";

const PLAY_OPTIONS: {
  key: PlaySegmentKey;
  label: string;
  gameMode: string;
  timeOfDay: string;
}[] = [
  { key: "ranked_peak", label: "Ranked (peak hours)", gameMode: "ranked", timeOfDay: "peak" },
  {
    key: "ranked_off_peak",
    label: "Ranked (off-peak)",
    gameMode: "ranked",
    timeOfDay: "off_peak",
  },
  {
    key: "social_peak",
    label: "Social play (peak hours)",
    gameMode: "social",
    timeOfDay: "peak",
  },
  {
    key: "social_off_peak",
    label: "Social play (off-peak)",
    gameMode: "social",
    timeOfDay: "off_peak",
  },
];

type LogEntry = { id: string; text: string };

type InvoicePreview = {
  line_items: {
    description: string;
    amount: number;
    quantity: number | null;
    unit_amount: number | null;
  }[];
  total: number;
  credits_applied: number;
  amount_due: number;
};

function fingerprintInvoicePreview(inv: InvoicePreview): string {
  return JSON.stringify({
    total: inv.total,
    credits: inv.credits_applied,
    due: inv.amount_due,
    lines: inv.line_items.map((li) => [li.description, li.amount]),
  });
}

/** Unbilled metered $ vs prepaid pool — used for both Stripe-preview and real-time est. (same as play gate, cents). */
function computePrepaidBurndown(unbilledSgd: number, prepaidPoolSgd: number) {
  const poolC = Math.round(prepaidPoolSgd * 100);
  const unbilledC = Math.round(unbilledSgd * 100);
  const headroomC = Math.max(0, poolC - unbilledC);
  const overC = Math.max(0, unbilledC - poolC);
  const usedFromPrepaidC = Math.min(unbilledC, poolC);
  const barPct = poolC > 0 ? Math.min(100, (usedFromPrepaidC / poolC) * 100) : 0;
  return {
    headroomSgd: headroomC / 100,
    overageSgd: overC / 100,
    usedFromPrepaidSgd: usedFromPrepaidC / 100,
    barPct,
    over100: unbilledC > poolC,
  };
}

function getEstUnbilledSgd(
  playing: boolean,
  invoiceTotal: number,
  unbilledAtSessionStart: number | null,
  sessionCharge: number,
): number {
  return playing && unbilledAtSessionStart != null
    ? Math.max(invoiceTotal, unbilledAtSessionStart + sessionCharge)
    : invoiceTotal;
}

export function GamingDemoClient({
  customerId,
  cadenceId,
}: {
  customerId: string;
  cadenceId: string;
}) {
  const [segmentKey, setSegmentKey] = useState<PlaySegmentKey>("ranked_peak");
  const segment = PLAY_OPTIONS.find((p) => p.key === segmentKey)!;

  const [playing, setPlaying] = useState(false);
  const [sessionPlayHours, setSessionPlayHours] = useState(0);
  const [sessionCharge, setSessionCharge] = useState(0);
  const [balance, setBalance] = useState<number | null>(null);
  /** Unbilled metered subtotal & prepaid cap (same model as /api/play). */
  const [cadenceSubtotalSgd, setCadenceSubtotalSgd] = useState<number | null>(null);
  const [prepaidPoolSgd, setPrepaidPoolSgd] = useState<number | null>(null);
  const [invoice, setInvoice] = useState<InvoicePreview | null>(null);
  const [invoicePreviewError, setInvoicePreviewError] = useState<string | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [topUpError, setTopUpError] = useState<string | null>(null);
  const [voidBusy, setVoidBusy] = useState(false);
  const [voidError, setVoidError] = useState<string | null>(null);
  const [topUpOpen, setTopUpOpen] = useState(false);
  const [topUpClientSecret, setTopUpClientSecret] = useState<string | null>(null);
  const [oneClickTopUpBusy, setOneClickTopUpBusy] = useState(false);
  const [hasDefaultCard, setHasDefaultCard] = useState<boolean | null>(null);
  const [defaultCardLabel, setDefaultCardLabel] = useState<string | null>(null);
  /**
   * Expected unbilled total (S$) when a play session with ticks ends, until
   * `invoices.create_preview` matches. Used in headroom so the value doesn’t
   * snap to a stale preview the moment you stop.
   */
  const [unbilledTargetAtLastSessionEndSgd, setUnbilledTargetAtLastSessionEndSgd] = useState<
    number | null
  >(null);
  const [lastCadencePreviewAt, setLastCadencePreviewAt] = useState<number | null>(null);
  /** Bumps when Stripe returns different cadence numbers than the last successful preview. */
  const [cadencePreviewRevision, setCadencePreviewRevision] = useState(0);
  const [cadenceTotalsJustUpdated, setCadenceTotalsJustUpdated] = useState(false);
  /** After Stop, show cadence as updating until Stripe returns a different preview than at stop (see ref). */
  const [cadencePreviewUpdatingAfterStop, setCadencePreviewUpdatingAfterStop] = useState(false);
  const cadencePreviewUpdatingAfterStopRef = useRef(false);
  /** Fingerprint of last successful preview when user pressed Stop; amber until API returns something else. */
  const cadenceFingerprintAtStopRef = useRef<string | null>(null);
  const invoicePreviewFingerprintRef = useRef<string | null>(null);

  const playTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Staggered refetches after each meter tick — Stripe may aggregate usage/credits a moment later. */
  const playSyncTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  /** Only one /api/play at a time (interval can overlap an in-flight request). */
  const playTickInFlightRef = useRef(false);
  /**
   * Latest play-gate inputs, updated at end of each render. `firePlayTick` reads this at call time
   * (avoids stale closure when invoice/session updates between interval fires).
   */
  const playGateRef = useRef<{
    playing: boolean;
    hasPool: boolean;
    estUnbilledCents: number;
    nextTickCents: number;
    poolCents: number;
  }>({
    playing: false,
    hasPool: false,
    estUnbilledCents: 0,
    nextTickCents: 0,
    poolCents: 0,
  });
  /**
   * Unbilled subtotal (S$) from cadence preview at the moment this session started.
   * State (not a ref) so the real-time est. recomputes on each tick; while playing,
   * est. = max(Stripe preview, this + sessionCharge).
   */
  const [unbilledAtSessionStartSgd, setUnbilledAtSessionStartSgd] = useState<number | null>(null);
  const pushLog = useCallback((text: string) => {
    setLogs((prev) => [{ id: crypto.randomUUID(), text }, ...prev].slice(0, 40));
  }, []);

  const fetchDefaultCard = useCallback(async () => {
    if (!customerId) return;
    try {
      const r = await fetch(
        `/api/credit-topup?customerId=${encodeURIComponent(customerId)}`,
        { cache: "no-store" },
      );
      const d = (await r.json()) as {
        hasDefaultPaymentMethod?: boolean;
        cardLabel?: string | null;
      };
      if (r.ok) {
        setHasDefaultCard(!!d.hasDefaultPaymentMethod);
        setDefaultCardLabel(typeof d.cardLabel === "string" ? d.cardLabel : null);
      }
    } catch {
      /* ignore */
    }
  }, [customerId]);

  useEffect(() => {
    void fetchDefaultCard();
  }, [fetchDefaultCard]);

  const fetchBalance = useCallback(async () => {
    if (!customerId) return;
    try {
      const qs = new URLSearchParams({ customerId });
      if (cadenceId) qs.set("cadenceId", cadenceId);
      const res = await fetch(`/api/balance?${qs}`, { cache: "no-store" });
      const data = (await res.json()) as {
        balance: number;
        cadence_subtotal_sgd?: number;
        prepaid_pool_sgd?: number;
      };
      if (res.ok) {
        setBalance(data.balance);
        if (cadenceId) {
          setCadenceSubtotalSgd(
            typeof data.cadence_subtotal_sgd === "number" ? data.cadence_subtotal_sgd : null,
          );
          setPrepaidPoolSgd(
            typeof data.prepaid_pool_sgd === "number" ? data.prepaid_pool_sgd : null,
          );
        } else {
          setCadenceSubtotalSgd(null);
          setPrepaidPoolSgd(null);
        }
      }
    } catch {
      /* ignore */
    }
  }, [customerId, cadenceId]);

  const fetchInvoice = useCallback(async () => {
    if (!customerId || !cadenceId) return;
    try {
      const qs = new URLSearchParams({ customerId, cadenceId });
      const res = await fetch(`/api/invoice-preview?${qs}`, { cache: "no-store" });
      const data = (await res.json()) as { error?: string } & Partial<InvoicePreview>;
      if (res.ok) {
        const inv = data as InvoicePreview;
        setInvoice(inv);
        setInvoicePreviewError(null);
        setLastCadencePreviewAt(Date.now());
        const fp = fingerprintInvoicePreview(inv);
        const prev = invoicePreviewFingerprintRef.current;
        if (prev === null) {
          invoicePreviewFingerprintRef.current = fp;
          setCadencePreviewRevision(1);
        } else if (prev !== fp) {
          invoicePreviewFingerprintRef.current = fp;
          setCadencePreviewRevision((n) => n + 1);
          setCadenceTotalsJustUpdated(true);
        }
        if (cadencePreviewUpdatingAfterStopRef.current) {
          const snap = cadenceFingerprintAtStopRef.current;
          if (snap === null || fp !== snap) {
            setCadencePreviewUpdatingAfterStop(false);
            cadenceFingerprintAtStopRef.current = null;
          }
        }
        setUnbilledTargetAtLastSessionEndSgd((target) => {
          if (target == null) return null;
          return Math.abs(inv.total - target) < 0.02 ? null : target;
        });
      } else {
        setInvoicePreviewError(
          typeof data.error === "string" ? data.error : "Could not load invoice preview",
        );
      }
    } catch {
      setInvoicePreviewError("Network error loading preview");
    }
  }, [customerId, cadenceId]);

  const runOneClickOrOpenCard = useCallback(
    async (options?: { collectNewCard?: boolean }) => {
      if (!customerId) return;
      setOneClickTopUpBusy(true);
      setTopUpError(null);
      try {
        const res = await fetch("/api/credit-topup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customerId,
            amountSgd: 1,
            collectNewCard: options?.collectNewCard === true,
          }),
        });
        const data = (await res.json()) as
          | { error: string }
          | { kind: "charged"; balance: number }
          | { kind: "action_required"; clientSecret: string; paymentIntentId: string }
          | { kind: "need_card"; clientSecret: string; paymentIntentId: string };
        if (!res.ok) {
          setTopUpError("error" in data ? data.error : "Top-up failed");
          return;
        }
        if (!("kind" in data)) {
          setTopUpError("Unexpected response from top-up");
          return;
        }
        if (data.kind === "charged") {
          setBalance(data.balance);
          setVoidError(null);
          void fetchInvoice();
          void fetchDefaultCard();
          pushLog("Top-up: S$1.00 charged to card and added to wallet.");
          return;
        }
        if (data.kind === "action_required" && data.clientSecret) {
          const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
          if (!pk) {
            setTopUpError("Set NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY to complete 3D Secure.");
            return;
          }
          const stripe = await loadStripe(pk);
          if (!stripe) {
            setTopUpError("Could not load Stripe.js");
            return;
          }
          // Server already confirmed; card is on the PI — do not use `confirmCardPayment` without
          // a CardElement (that misfires for redirect/APM and triggers return_url / Dashboard errors).
          const { error, paymentIntent } = await stripe.handleNextAction({
            clientSecret: data.clientSecret,
          });
          if (error || !paymentIntent || paymentIntent.status !== "succeeded") {
            setTopUpError(error?.message ?? "Card authentication did not complete");
            return;
          }
          const c2 = await fetch("/api/credit-topup-confirm", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ customerId, paymentIntentId: paymentIntent.id }),
          });
          const d2 = (await c2.json()) as { error?: string; balance?: number };
          if (!c2.ok) {
            setTopUpError(d2.error ?? "Could not add credit");
            return;
          }
          if (typeof d2.balance === "number") setBalance(d2.balance);
          setVoidError(null);
          void fetchInvoice();
          void fetchDefaultCard();
          pushLog("Top-up: S$1.00 added to wallet after card step.");
          return;
        }
        if (data.kind === "need_card" && data.clientSecret) {
          setTopUpClientSecret(data.clientSecret);
          setTopUpOpen(true);
        }
      } finally {
        setOneClickTopUpBusy(false);
      }
    },
    [customerId, fetchInvoice, fetchDefaultCard, pushLog],
  );

  useEffect(() => {
    if (!cadenceTotalsJustUpdated) return;
    const t = window.setTimeout(() => setCadenceTotalsJustUpdated(false), 10_000);
    return () => window.clearTimeout(t);
  }, [cadenceTotalsJustUpdated]);

  useEffect(() => {
    cadencePreviewUpdatingAfterStopRef.current = cadencePreviewUpdatingAfterStop;
  }, [cadencePreviewUpdatingAfterStop]);

  /** Push refreshes when credit grants change (SSE). Webhooks + our credit APIs call `notifyBillingRefresh`. */
  /** After 3DS or similar redirect, Stripe appends `payment_intent` query params; finalize grant + clean URL. */
  useEffect(() => {
    if (typeof window === "undefined" || !customerId) return;
    const u = new URL(window.location.href);
    const clientSecret = u.searchParams.get("payment_intent_client_secret");
    if (!u.searchParams.get("payment_intent") || !clientSecret) return;
    let cancelled = false;
    (async () => {
      const { loadStripe } = await import("@stripe/stripe-js");
      const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
      if (!pk) return;
      const stripe = await loadStripe(pk);
      if (!stripe || cancelled) return;
      const { error, paymentIntent } = await stripe.retrievePaymentIntent(clientSecret);
      if (cancelled || error || !paymentIntent) return;
      if (paymentIntent.status !== "succeeded" || !paymentIntent.id) {
        u.searchParams.delete("payment_intent");
        u.searchParams.delete("payment_intent_client_secret");
        u.searchParams.delete("redirect_status");
        window.history.replaceState({}, "", `${u.pathname}${u.search}`);
        return;
      }
      const res = await fetch("/api/credit-topup-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, paymentIntentId: paymentIntent.id }),
      });
      const data = (await res.json()) as { error?: string; balance?: number };
      u.searchParams.delete("payment_intent");
      u.searchParams.delete("payment_intent_client_secret");
      u.searchParams.delete("redirect_status");
      window.history.replaceState({}, "", `${u.pathname}${u.search}`);
      if (cancelled) return;
      if (res.ok && typeof data.balance === "number") {
        setBalance(data.balance);
        setTopUpError(null);
        void fetchInvoice();
        pushLog("Top-up: payment complete; credit added to wallet.");
      } else {
        setTopUpError(data.error ?? "Could not finalize top-up after redirect");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [customerId, fetchInvoice, pushLog]);

  useEffect(() => {
    if (!customerId) return;
    const es = new EventSource("/api/billing-events");
    es.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data as string) as { type?: string };
        if (data.type === "refresh") {
          void fetchBalance();
          void fetchInvoice();
        }
      } catch {
        /* ignore */
      }
    };
    return () => es.close();
  }, [customerId, fetchBalance, fetchInvoice]);

  /**
   * Polling fallback: faster while playing, and while a session just ended and we’re
   * still waiting for cadence preview to catch up to meter events (avoids 25s gaps).
   */
  useEffect(() => {
    const waitForPreviewCatchUp = unbilledTargetAtLastSessionEndSgd != null;
    const periodMs = playing || waitForPreviewCatchUp ? 3_000 : 25_000;
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void fetchBalance();
      void fetchInvoice();
    };
    const first = setTimeout(tick, 0);
    const id = setInterval(tick, periodMs);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [playing, unbilledTargetAtLastSessionEndSgd, fetchBalance, fetchInvoice]);

  useEffect(() => {
    return () => {
      for (const t of playSyncTimersRef.current) clearTimeout(t);
      playSyncTimersRef.current = [];
    };
  }, []);

  const runPlaySessionEndEffects = useCallback(() => {
    if (
      (sessionPlayHours > 0 || sessionCharge > 0) &&
      unbilledAtSessionStartSgd != null
    ) {
      setUnbilledTargetAtLastSessionEndSgd(
        unbilledAtSessionStartSgd + sessionCharge,
      );
    } else {
      setUnbilledTargetAtLastSessionEndSgd(null);
    }
    setUnbilledAtSessionStartSgd(null);
    for (const t of playSyncTimersRef.current) clearTimeout(t);
    playSyncTimersRef.current = [];
    if (sessionPlayHours > 0 || sessionCharge > 0) {
      cadenceFingerprintAtStopRef.current = invoicePreviewFingerprintRef.current;
      setCadencePreviewUpdatingAfterStop(true);
      const syncBilling = () => {
        void fetchBalance();
        void fetchInvoice();
      };
      syncBilling();
      playSyncTimersRef.current.push(
        setTimeout(syncBilling, 700),
        setTimeout(syncBilling, 2000),
      );
    }
  }, [sessionPlayHours, sessionCharge, unbilledAtSessionStartSgd, fetchBalance, fetchInvoice]);

  const endPlayForPrepaidLimit = useCallback(
    (logMessage: string) => {
      if (playTimer.current) {
        clearInterval(playTimer.current);
        playTimer.current = null;
      }
      setPlaying((wasPlaying) => {
        if (!wasPlaying) return false;
        runPlaySessionEndEffects();
        return false;
      });
      queueMicrotask(() => pushLog(logMessage));
    },
    [runPlaySessionEndEffects, pushLog],
  );

  const firePlayTick = useCallback(async () => {
    if (!customerId || !cadenceId) {
      if (!cadenceId) pushLog("Missing billing cadence id (set NEXT_PUBLIC_STRIPE_BILLING_CADENCE_ID).");
      return;
    }
    if (playTickInFlightRef.current) return;
    const g = playGateRef.current;
    if (!g.playing) return;
    if (!g.hasPool) return;
    /**
     * Same “can we afford the next tick?” as /api/play (cents) using real-time unbilled est.
     * Stops a race where headroom is already S$0.00 in the UI but a tick’s fetch is still in flight
     * or the interval fired once more before the 3s handler was cleared.
     */
    if (g.estUnbilledCents + g.nextTickCents > g.poolCents) {
      endPlayForPrepaidLimit(
        "Stopped: next play tick would exceed the prepaid cap (not billed).",
      );
      return;
    }
    const h = PLAY_TICK_HOURS;
    playTickInFlightRef.current = true;
    try {
      const res = await fetch("/api/play", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerId,
          cadenceId,
          gameMode: segment.gameMode,
          timeOfDay: segment.timeOfDay,
          playHours: h,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        code?: string;
        charge_estimate?: number;
      };
      if (res.status === 402) {
        if (playTimer.current) {
          clearInterval(playTimer.current);
          playTimer.current = null;
        }
        pushLog(`Stopped: ${data.error ?? "Out of credit"}`);
        runPlaySessionEndEffects();
        setPlaying(false);
        void fetchBalance();
        return;
      }
      if (!res.ok) {
        pushLog(`Error: ${data.error ?? res.statusText}`);
        return;
      }
      /**
       * Do not require `playGateRef.current.playing` here. If the user stopped during
       * this request, the meter was still created on Stripe; skipping would desync
       * the event log / session from meter_events (5 in Dashboard, 4 lines in UI).
       */
      const est = data.charge_estimate as number;
      setSessionPlayHours((x) => x + h);
      setSessionCharge((c) => Math.round((c + est) * 100) / 100);
      pushLog(
        `${h} h on ${segment.label} — S$${est.toFixed(2)} est.`,
      );

      for (const t of playSyncTimersRef.current) clearTimeout(t);
      playSyncTimersRef.current = [];
      const syncBilling = () => {
        void fetchBalance();
        void fetchInvoice();
      };
      syncBilling();
      playSyncTimersRef.current.push(
        setTimeout(syncBilling, 700),
        setTimeout(syncBilling, 2000),
      );
    } finally {
      playTickInFlightRef.current = false;
    }
  }, [customerId, cadenceId, segment, pushLog, fetchBalance, fetchInvoice, runPlaySessionEndEffects, endPlayForPrepaidLimit]);

  useEffect(() => {
    if (!playing) {
      if (playTimer.current) {
        clearInterval(playTimer.current);
        playTimer.current = null;
      }
      return;
    }
    const first = setTimeout(() => void firePlayTick(), 0);
    playTimer.current = setInterval(() => void firePlayTick(), 3000);
    return () => {
      clearTimeout(first);
      if (playTimer.current) clearInterval(playTimer.current);
    };
  }, [playing, firePlayTick]);

  const { estUnbilledSgd, burndownEst, estHeadroomSgd } = useMemo(() => {
    const stripeU = invoice != null ? invoice.total : 0;
    const fromSession = getEstUnbilledSgd(
      playing,
      stripeU,
      unbilledAtSessionStartSgd,
      sessionCharge,
    );
    /**
     * After stop, the cadence preview often lags behind the meter. Keep showing at least
     * the unbilled total we had at end-of-session until preview reaches it (and we clear
     * `unbilledTargetAtLastSessionEndSgd` in fetchInvoice).
     */
    const postStopFloor =
      !playing && unbilledTargetAtLastSessionEndSgd != null
        ? Math.max(stripeU, unbilledTargetAtLastSessionEndSgd)
        : fromSession;
    const estU = postStopFloor;
    if (!invoice || typeof prepaidPoolSgd !== "number") {
      return {
        estUnbilledSgd: estU,
        burndownEst: null as ReturnType<typeof computePrepaidBurndown> | null,
        estHeadroomSgd: null as number | null,
      };
    }
    const bEst = computePrepaidBurndown(estU, prepaidPoolSgd);
    return {
      estUnbilledSgd: estU,
      burndownEst: bEst,
      estHeadroomSgd: bEst.headroomSgd,
    };
  }, [
    invoice,
    playing,
    unbilledAtSessionStartSgd,
    sessionCharge,
    prepaidPoolSgd,
    unbilledTargetAtLastSessionEndSgd,
  ]);

  const PREPAID_HEADROOM_STOP_SGD = 0.005;
  useEffect(() => {
    if (!playing) return;
    if (estHeadroomSgd == null) return;
    if (estHeadroomSgd > PREPAID_HEADROOM_STOP_SGD) return;
    queueMicrotask(() =>
      endPlayForPrepaidLimit("Stopped: real-time prepaid headroom reached S$0.00."),
    );
  }, [playing, estHeadroomSgd, endPlayForPrepaidLimit]);

  const togglePlay = () => {
    if (!customerId) return;
    if (!playing) {
      setLogs([]);
    }
    setPlaying((prev) => {
      const next = !prev;
      if (next) {
        setSessionPlayHours(0);
        setSessionCharge(0);
        setUnbilledTargetAtLastSessionEndSgd(null);
        setUnbilledAtSessionStartSgd(
          invoice != null ? invoice.total : (cadenceSubtotalSgd ?? 0),
        );
        setCadencePreviewUpdatingAfterStop(false);
        cadenceFingerprintAtStopRef.current = null;
      } else {
        runPlaySessionEndEffects();
      }
      return next;
    });
  };

  const onVoidAllCredits = async () => {
    if (!customerId) return;
    if (
      !window.confirm(
        "Void all credit grants for this demo customer? Remaining stored value goes to zero. This cannot be undone.",
      )
    ) {
      return;
    }
    setVoidBusy(true);
    setVoidError(null);
    try {
      const res = await fetch("/api/credits-void-all", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId }),
      });
      const data = (await res.json()) as {
        error?: string;
        balance?: number;
        voided?: number;
        errors?: string[];
      };
      if (!res.ok) {
        setVoidError(data.error ?? "Could not void credits");
        return;
      }
      if (typeof data.balance === "number") setBalance(data.balance);
      void fetchInvoice();
      const n = data.voided ?? 0;
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        setVoidError(
          `${data.errors.length} grant(s) could not be voided (see event log for IDs).`,
        );
      }
      const partial =
        Array.isArray(data.errors) && data.errors.length > 0
          ? ` Some grants could not be voided (${data.errors.length}).`
          : "";
      pushLog(`Delete credits: voided ${n} Stripe credit grant(s).${partial}`);
      if (n > 1) {
        pushLog(
          "Each +S$1 top-up and each recurring credit line is a separate grant record.",
        );
      }
      if (Array.isArray(data.errors) && data.errors[0]) {
        pushLog(`Stripe: ${data.errors[0]}`);
      }
    } finally {
      setVoidBusy(false);
    }
  };

  const showCadenceUpdating =
    cadencePreviewUpdatingAfterStop && !cadenceTotalsJustUpdated;

  const nextTickSgd = chargeForPlayHours(segmentKey, PLAY_TICK_HOURS);
  const canStart = (() => {
    if (!cadenceId || cadenceSubtotalSgd === null || prepaidPoolSgd === null) return false;
    const subC = Math.round(cadenceSubtotalSgd * 100);
    const needC = Math.round(nextTickSgd * 100);
    const poolC = Math.round(prepaidPoolSgd * 100);
    return subC + needC <= poolC;
  })();

  useLayoutEffect(() => {
    const nextTickCents = Math.round(nextTickSgd * 100);
    const poolCents = prepaidPoolSgd != null ? Math.round(prepaidPoolSgd * 100) : 0;
    playGateRef.current = {
      playing,
      hasPool: typeof prepaidPoolSgd === "number" && !Number.isNaN(prepaidPoolSgd),
      estUnbilledCents: Math.round(estUnbilledSgd * 100),
      nextTickCents,
      poolCents,
    };
  }, [playing, estUnbilledSgd, nextTickSgd, prepaidPoolSgd]);

  return (
    <div className="flex h-dvh max-h-dvh flex-col overflow-hidden bg-zinc-100 text-zinc-900 antialiased">
      <main className="mx-auto flex min-h-0 w-full max-w-[1600px] flex-1 gap-2 px-2 pb-1.5 pt-2 lg:flex-row lg:gap-3 lg:px-3">
        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm lg:p-4">
          <div className="shrink-0">
            <h2 className="text-xs font-semibold uppercase tracking-[0.18em] text-zinc-500">
              Player account
            </h2>
            <div className="mt-2 flex flex-wrap items-end justify-between gap-2">
              <div>
                <p className="text-2xl font-semibold tracking-tight text-zinc-900">Gamer Tan</p>
                <p className="text-sm text-zinc-600">@gamer123</p>
              </div>
              <div
                className="rounded-md border border-violet-200/80 bg-violet-50/80 px-2.5 py-1 text-xs font-medium text-violet-900"
                style={{ borderLeftColor: ACCENT, borderLeftWidth: 3 }}
              >
                Pro pass · UBB
              </div>
            </div>

            <div className="mt-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.15em] text-zinc-500">Prepaid burndown</p>
              <p className="mt-1 line-clamp-2 text-[10px] leading-relaxed text-zinc-500">
                Grant pool vs unbilled meters. Credit = Stripe customer balance.
              </p>
              <dl className="mt-2.5 grid grid-cols-2 gap-2.5 sm:gap-3">
                <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3 shadow-sm ring-2 ring-emerald-500/50 ring-offset-1 ring-offset-zinc-50">
                  <dt className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Headroom (est.)</dt>
                  <dd
                    className={`mt-1.5 text-2xl font-semibold tabular-nums tracking-tight ${
                      burndownEst && burndownEst.headroomSgd <= 0.005 ? "text-amber-800" : "text-zinc-900"
                    }`}
                  >
                    {burndownEst && invoice && typeof prepaidPoolSgd === "number"
                      ? `S$${burndownEst.headroomSgd.toFixed(2)}`
                      : "—"}
                  </dd>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3 shadow-sm">
                  <dt className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Credit (Stripe)</dt>
                  <dd className="mt-1.5 text-2xl font-semibold tabular-nums tracking-tight text-zinc-900">
                    {balance != null ? `S$${balance.toFixed(2)}` : "—"}
                  </dd>
                </div>
              </dl>
              {!playing && unbilledTargetAtLastSessionEndSgd != null ? (
                <p className="mt-1.5 text-[10px] text-zinc-500">Headroom will match cadence preview in a few seconds…</p>
              ) : null}
              {invoicePreviewError ? (
                <p className="mt-1.5 text-xs text-amber-800/90">Couldn’t load headroom: {invoicePreviewError}</p>
              ) : null}
              {topUpOpen ? (
                <GamingCreditTopUpForm
                  customerId={customerId}
                  amountSgd={1}
                  accent={ACCENT}
                  initialClientSecret={topUpClientSecret}
                  onSuccess={(b) => {
                    setTopUpOpen(false);
                    setTopUpClientSecret(null);
                    setBalance(b);
                    setTopUpError(null);
                    setVoidError(null);
                    void fetchInvoice();
                    void fetchDefaultCard();
                    pushLog("Top-up: S$1.00 added to wallet after payment.");
                  }}
                  onCancel={() => {
                    setTopUpOpen(false);
                    setTopUpClientSecret(null);
                    setTopUpError(null);
                  }}
                  onError={(m) => setTopUpError(m || null)}
                />
              ) : (
                <div className="mt-2 space-y-2">
                  {hasDefaultCard && defaultCardLabel ? (
                    <p className="text-[11px] leading-snug text-zinc-500">
                      Next charge: <span className="font-medium text-zinc-700">{defaultCardLabel}</span>
                    </p>
                  ) : null}
                  <div className="flex gap-2">
                    <button
                      type="button"
                      disabled={voidBusy || oneClickTopUpBusy || !customerId}
                      onClick={() => void runOneClickOrOpenCard()}
                      className="flex-1 rounded-lg py-2.5 text-sm font-semibold text-white shadow-sm transition hover:opacity-95 disabled:opacity-40"
                      style={{ backgroundColor: ACCENT }}
                    >
                      {oneClickTopUpBusy ? "…" : "Add S$1 credit"}
                    </button>
                    <button
                      type="button"
                      disabled={voidBusy || oneClickTopUpBusy || !customerId}
                      onClick={() => void onVoidAllCredits()}
                      className="flex-1 rounded-lg border border-violet-300 bg-violet-50/90 py-2.5 text-sm font-medium text-violet-900 transition hover:bg-violet-100 disabled:opacity-40"
                    >
                      {voidBusy ? "…" : "Delete credits"}
                    </button>
                  </div>
                  {hasDefaultCard ? (
                    <button
                      type="button"
                      disabled={voidBusy || oneClickTopUpBusy || !customerId}
                      onClick={() => {
                        setTopUpError(null);
                        void runOneClickOrOpenCard({ collectNewCard: true });
                      }}
                      className="w-full rounded-md border border-zinc-200 bg-zinc-50/90 py-1.5 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 disabled:opacity-40"
                    >
                      Use a different card
                    </button>
                  ) : null}
                </div>
              )}
              {topUpError ? <p className="mt-1.5 text-xs text-red-600">{topUpError}</p> : null}
              {voidError ? <p className="mt-1.5 text-xs text-red-600">{voidError}</p> : null}
            </div>
          </div>

          <div className="relative mt-3 min-h-0 w-full flex-1 overflow-hidden rounded-xl border border-zinc-200 bg-gradient-to-b from-slate-900/5 to-slate-900/10">
            <svg
              className="h-full w-full min-h-[160px]"
              viewBox="0 0 1000 256"
              preserveAspectRatio="xMidYMid slice"
              aria-hidden
            >
              <title>{playing ? "Session in progress" : "Session idle"}</title>
              <defs>
                <linearGradient id="marioSky" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0%" stopColor="#0d47a1" />
                  <stop offset="45%" stopColor="#1c7ed6" />
                  <stop offset="100%" stopColor="#74c0fc" />
                </linearGradient>
                <linearGradient id="marioGrass" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#40c057" />
                  <stop offset="100%" stopColor="#2b8a3e" />
                </linearGradient>
                <filter id="pixelCrisp" x="-5%" y="-5%" width="110%" height="110%">
                  <feComponentTransfer>
                    <feFuncA type="table" tableValues="0 1" />
                  </feComponentTransfer>
                </filter>
                <filter id="sunBloom" x="-30%" y="-30%" width="160%" height="160%">
                  <feGaussianBlur stdDeviation="2" result="b" />
                  <feMerge>
                    <feMergeNode in="b" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
                <filter id="coinGloss" x="-20%" y="-20%" width="140%" height="140%">
                  <feGaussianBlur stdDeviation="0.3" result="a" />
                  <feMerge>
                    <feMergeNode in="a" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              <rect width="1000" height="256" fill="url(#marioSky)" />
              {playing
                ? Array.from({ length: 14 }, (_, i) => {
                    const rx = 50 + (i * 37) % 900;
                    const ry = 14 + (i * 19) % 80;
                    return (
                      <circle key={`s-${i}`} cx={rx} cy={ry} r="1" fill="#fff" opacity="0.35">
                        <animate
                          attributeName="opacity"
                          values="0.1;0.4;0.1"
                          dur={`${0.8 + (i % 3) * 0.3}s`}
                          begin={`${i * 0.1}s`}
                          repeatCount="indefinite"
                        />
                      </circle>
                    );
                  })
                : null}
              <g opacity="0.32" fill="rgba(255,255,255,0.88)">
                {playing ? (
                  <animateTransform
                    attributeName="transform"
                    type="translate"
                    values="0,0; -100,0; 0,0"
                    dur="24s"
                    repeatCount="indefinite"
                  />
                ) : null}
                {[[80, 32, 0.8], [420, 22, 1.05], [700, 38, 0.9], [920, 30, 0.75], [1180, 25, 0.85]].map(
                  ([cx, cy, s], i) => (
                    <g key={`cf-${i}`} transform={`translate(${cx} ${cy}) scale(${s})`}>
                      <ellipse cx="0" cy="0" rx="32" ry="14" />
                      <ellipse cx="-22" cy="3" rx="22" ry="11" />
                      <ellipse cx="22" cy="1" rx="20" ry="9" />
                    </g>
                  )
                )}
              </g>
              {playing
                ? Array.from({ length: 6 }, (_, i) => {
                    return (
                      <g key={`cpar-${i}`} opacity="0.5" fill="rgba(255,255,255,0.5)">
                        <animateTransform
                          attributeName="transform"
                          type="translate"
                          values="0,0; -120,0; 0,0"
                          dur={`${7 + (i % 3)}s`}
                          begin={`${i * 0.8}s`}
                          repeatCount="indefinite"
                        />
                        <g transform={`translate(${150 + i * 140} ${32 + (i % 2) * 3})`}>
                          <ellipse cx="0" cy="0" rx="22" ry="8" />
                          <ellipse cx="-12" cy="1" rx="12" ry="5" />
                          <ellipse cx="12" cy="0" rx="10" ry="5" />
                        </g>
                      </g>
                    );
                  })
                : null}
              <circle
                cx="900"
                cy="48"
                r="20"
                fill="#ffd43b"
                filter="url(#sunBloom)"
                opacity="0.95"
              />
              <path
                d="M-20,200 Q 200,180 500,190 T 1020,200 L 1020,300 L -20,300 Z"
                fill="rgba(64, 192, 87, 0.3)"
              />
              <rect x="0" y="212" width="1000" height="44" fill="url(#marioGrass)" />
              <line x1="0" y1="212" x2="1000" y2="212" stroke="#37b24d" strokeWidth="2" />
              {Array.from({ length: 50 }, (_, i) => {
                const x = (i / 50) * 1000;
                return (
                  <line
                    key={`gr-${i}`}
                    x1={x}
                    y1="220"
                    x2={x + 3}
                    y2="216"
                    stroke="rgba(0,0,0,0.08)"
                    strokeWidth="0.35"
                    opacity="0.5"
                  />
                );
              })}
              {(
                [
                  { x: 50, w: 12, y: 150 },
                  { x: 260, w: 8, y: 128 },
                  { x: 450, w: 10, y: 140 },
                  { x: 680, w: 7, y: 118 },
                  { x: 840, w: 9, y: 150 },
                ] as { x: number; w: number; y: number }[]
              ).flatMap(({ x, w, y: yPlat }, pi) => {
                const bsz = 16;
                return Array.from({ length: w }, (_, b) => (
                  <g key={`b-${pi}-${b}`} transform={`translate(${x + b * bsz} ${yPlat})`}>
                    <rect
                      x="0"
                      y="0"
                      width={bsz - 0.5}
                      height={bsz - 0.5}
                      fill="#9c4221"
                      stroke="#5c2d0e"
                      strokeWidth="0.5"
                    />
                    {[0, 1, 2, 3].map((g) => (
                      <line
                        key={g}
                        x1="0"
                        y1={4 * g + 0.1}
                        x2={bsz}
                        y2={4 * g + 0.1}
                        stroke="rgba(0,0,0,0.12)"
                        strokeWidth="0.2"
                      />
                    ))}
                    {[0, 1, 2, 3].map((g) => (
                      <line
                        key={`v${g}`}
                        x1={4 * g + 0.1}
                        y1="0"
                        x2={4 * g + 0.1}
                        y2={bsz}
                        stroke="rgba(0,0,0,0.1)"
                        strokeWidth="0.2"
                      />
                    ))}
                  </g>
                ));
              })}
              {(
                [
                  [100, 133],
                  [320, 110],
                  [500, 122],
                  [700, 98],
                  [900, 130],
                  [420, 124],
                ] as [number, number][]
              ).map(([ux, uy], i) => (
                <g key={`c-${i}`} filter="url(#coinGloss)">
                  <circle cx={ux} cy={uy} r="6.5" fill="#d4a017" stroke="#5c3d0a" strokeWidth="0.8" />
                  {playing ? (
                    <animate
                      attributeName="opacity"
                      values="0.5;0.9;0.5"
                      dur="0.75s"
                      begin={`${i * 0.1}s`}
                      repeatCount="indefinite"
                    />
                  ) : null}
                </g>
              ))}
              {playing ? (
                <g transform="translate(900, 12)">
                  <rect x="0" y="0" width="84" height="20" rx="4" fill="rgba(0,0,0,0.4)" />
                  <circle cx="12" cy="10" r="3.2" fill="#2ecc71">
                    <animate
                      attributeName="opacity"
                      values="1;0.35;1"
                      dur="0.5s"
                      repeatCount="indefinite"
                    />
                  </circle>
                  <text
                    x="20"
                    y="13.5"
                    className="fill-white"
                    fontSize="9"
                    fontWeight="600"
                    letterSpacing="0.05em"
                  >
                    LIVE
                  </text>
                </g>
              ) : null}
              {(() => {
                const p = 2.6;
                const rowsH = 8;
                const feetOnGroundY = 212;
                const lift = rowsH * p;
                /** Wide path, short hops (≈8–16px) — no 150+ “space jump” */
                const playPath =
                  "500,212; 380,212; 250,211; 420,201; 580,212; 700,202; 780,201; 650,211; 540,212; 500,212";
                const k = "0;0.11;0.24;0.35;0.5;0.6;0.7;0.8;0.9;1";
                const palette: Record<string, string> = {
                  C: "#e03131",
                  P: "#fcc419",
                  M: "#5c3d1e",
                  R: "#4dabf7",
                  S: "#1971c2",
                  B: "#4a2c16",
                };
                const grid = [
                  "___CCC___",
                  "__CCCCC__",
                  "__PPMMP__",
                  "__MMPMM__",
                  "___CC____",
                  "__RRR_RR_",
                  "_S_____S_",
                  "BB_____BB",
                ];
                const pixelArt = (
                  <g
                    filter="url(#pixelCrisp)"
                    transform={`translate(0, ${-lift})`}
                    shapeRendering="crispEdges"
                  >
                    {grid.flatMap((row, yIdx) =>
                      row.split("").map((ch, xIdx) => {
                        if (ch === "_") return null;
                        const fill = palette[ch as keyof typeof palette];
                        if (fill == null) return null;
                        return (
                          <rect
                            key={`m-${xIdx}-${yIdx}`}
                            x={(xIdx - 4) * p}
                            y={yIdx * p}
                            width={p * 0.98}
                            height={p * 0.98}
                            fill={fill}
                          />
                        );
                      })
                    )}
                  </g>
                );
                if (playing) {
                  return (
                    <g>
                      <animateTransform
                        attributeName="transform"
                        type="translate"
                        values={playPath}
                        keyTimes={k}
                        dur="6s"
                        repeatCount="indefinite"
                      />
                      {pixelArt}
                    </g>
                  );
                }
                return (
                  <g transform={`translate(500, ${feetOnGroundY})`}>
                    <g>
                      <animateTransform
                        attributeName="transform"
                        type="translate"
                        additive="sum"
                        values="0,0; 0,-0.5; 0,0"
                        keyTimes="0;0.5;1"
                        dur="1.6s"
                        repeatCount="indefinite"
                      />
                      {pixelArt}
                    </g>
                  </g>
                );
              })()}
              <text
                x="500"
                y="246"
                textAnchor="middle"
                fill="rgba(241,245,249,0.92)"
                fontSize="11"
                style={{ textShadow: "0 1px 1px rgba(0,0,0,0.35)" }}
              >
                {playing ? "Session live · usage ticks every 3s" : "Start a session to simulate play"}
              </text>
            </svg>
          </div>

          <div className="mt-3 shrink-0">
            <label className="block text-xs font-medium uppercase tracking-wider text-zinc-600">
              Game mode
            </label>
            <select
              className="mt-1.5 w-full rounded-lg border border-zinc-200 bg-white px-3 py-2.5 text-sm text-zinc-900 outline-none focus:border-[#635BFF]/55 focus:ring-2 focus:ring-[#635BFF]/25"
              value={segmentKey}
              onChange={(e) => setSegmentKey(e.target.value as PlaySegmentKey)}
              disabled={playing}
            >
              {PLAY_OPTIONS.map((o) => (
                <option key={o.key} value={o.key}>
                  {o.label} — S$
                  {chargeForPlayHours(o.key, 1).toFixed(2)}/h
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={togglePlay}
              disabled={
                !customerId || !cadenceId || (!playing && (prepaidPoolSgd === null || !canStart))
              }
              title={
                !playing && !canStart && prepaidPoolSgd != null
                  ? "This tick would push unbilled play past your prepaid credit. Add S$1 or use a lower rate."
                  : undefined
              }
              className="mt-3 w-full rounded-lg py-3 text-base font-semibold tracking-wide text-white shadow-md transition hover:brightness-105 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40"
              style={{ backgroundColor: ACCENT }}
            >
              {playing ? "Stop" : "Start play session"}
            </button>
            {!cadenceId ? (
              <p className="mt-1.5 text-center text-xs text-amber-800">Set a billing cadence id in .env to gate play by prepaid credit.</p>
            ) : prepaidPoolSgd === null ? (
              <p className="mt-1.5 text-center text-xs text-zinc-500">Loading play budget…</p>
            ) : null}
          </div>
        </section>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm lg:p-4">
          <h2 className="text-xs font-semibold uppercase tracking-[0.18em] text-zinc-500">
            Live usage meter
          </h2>
          <p className="mt-1.5 line-clamp-3 text-xs leading-relaxed text-zinc-600">
            Session = this run only (since you last pressed Start — stats reset; event log is cleared
            on each new Start so it lines up with these numbers).
          </p>
          <dl className="mt-3 grid shrink-0 grid-cols-2 gap-3">
            <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3">
              <dt className="text-[11px] uppercase tracking-wide text-zinc-500">Session play</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums text-zinc-900">
                {sessionPlayHours.toFixed(1)}{" "}
                <span className="text-base font-normal text-zinc-500">h</span>
              </dd>
            </div>
            <div className="rounded-lg border border-zinc-200 bg-zinc-50/80 p-3">
              <dt className="text-[11px] uppercase tracking-wide text-zinc-500">Session estimate</dt>
              <dd className="mt-1 text-2xl font-semibold tabular-nums text-zinc-900">S${sessionCharge.toFixed(2)}</dd>
            </div>
          </dl>

          <h3 className="mt-3 shrink-0 text-xs font-semibold uppercase tracking-wider text-zinc-500">
            Event log (this run)
          </h3>
          <ul className="mt-2 min-h-0 flex-1 space-y-2 overflow-y-auto rounded-lg border border-zinc-200 bg-zinc-50/90 p-3 font-mono text-xs leading-snug text-zinc-800 overscroll-contain">
            {logs.length === 0 ? (
              <li className="text-zinc-400">No meter events yet.</li>
            ) : (
              logs.map((l) => (
                <li key={l.id} className="border-b border-zinc-200/80 pb-2 last:border-0 last:pb-0">
                  {l.text}
                </li>
              ))
            )}
          </ul>
        </section>

        <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200/90 bg-white p-3 shadow-sm lg:p-4">
          <h2 className="text-xs font-semibold uppercase tracking-[0.18em] text-zinc-500">
            Billing summary
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-zinc-600">
            <span className="font-medium text-zinc-900">Session</span> = this play run only.{" "}
            <span className="font-medium text-zinc-900">Cadence</span> = full billing period.
          </p>
          {cadenceId ? (
            <a
              href="https://dashboard.stripe.com/test/pricing-plans"
              target="_blank"
              rel="noreferrer"
              className="mt-1 inline-block text-xs text-violet-700 underline decoration-violet-300 underline-offset-2 hover:text-violet-900"
            >
              Pricing plans (Stripe Dashboard)
            </a>
          ) : null}

          <div
            className={`mt-2 flex min-h-0 flex-1 flex-col overflow-y-auto rounded-xl border bg-zinc-50/80 p-3 transition-[box-shadow,ring-color,border-color] duration-500 overscroll-contain ${
              cadenceTotalsJustUpdated
                ? "border-emerald-300 ring-2 ring-emerald-400/40 shadow-[0_0_20px_rgba(52,211,153,0.2)]"
                : showCadenceUpdating
                  ? "border-amber-300 ring-2 ring-amber-400/35 shadow-[0_0_18px_rgba(245,158,11,0.18)]"
                  : "border-zinc-200"
            }`}
          >
            {invoice ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                      Cadence preview (Stripe)
                    </p>
                    {cadencePreviewRevision > 0 ? (
                      <p className="mt-1 text-xs text-zinc-600">
                        Revision{" "}
                        <span className="font-mono tabular-nums text-zinc-800">{cadencePreviewRevision}</span>
                        {lastCadencePreviewAt ? (
                          <span className="ml-1.5 font-mono tabular-nums text-zinc-500">
                            · {new Date(lastCadencePreviewAt).toLocaleTimeString()}
                          </span>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                  {cadenceTotalsJustUpdated ? (
                    <span
                      className="shrink-0 rounded-md bg-emerald-100 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-800 motion-safe:animate-pulse"
                      role="status"
                    >
                      Updated
                    </span>
                  ) : showCadenceUpdating ? (
                    <span
                      className="shrink-0 rounded-md bg-amber-100 px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-amber-900 motion-safe:animate-pulse"
                      role="status"
                    >
                      Updating
                    </span>
                  ) : null}
                </div>
                <ul className="mt-3 space-y-2 text-sm">
                  {invoice.line_items.map((li, i) => (
                    <li
                      key={`${li.description}-${i}`}
                      className="flex justify-between gap-2 border-b border-zinc-200/90 pb-2 last:border-0"
                    >
                      <span className="text-zinc-800">{li.description}</span>
                      <span className="shrink-0 tabular-nums text-zinc-900">S${li.amount.toFixed(2)}</span>
                    </li>
                  ))}
                </ul>
                <div className="mt-3 flex justify-between border-t border-zinc-200 pt-3 text-sm">
                  <span className="text-zinc-600">Credits applied</span>
                  <span className="tabular-nums font-medium text-emerald-700">
                    −S${invoice.credits_applied.toFixed(2)}
                  </span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-zinc-600">Subtotal (metered)</span>
                  <span className="tabular-nums text-zinc-900">S${invoice.total.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-base font-semibold">
                  <span className="text-zinc-900">Balance due</span>
                  <span className="tabular-nums text-zinc-900">S${invoice.amount_due.toFixed(2)}</span>
                </div>
              </>
            ) : invoicePreviewError ? (
              <p className="text-sm text-red-600">{invoicePreviewError}</p>
            ) : (
              <p className="text-sm text-zinc-500">
                {customerId && cadenceId
                  ? "Loading preview…"
                  : "Set customer and billing cadence IDs from setup."}
              </p>
            )}
          </div>

          <div className="mt-auto flex shrink-0 items-center justify-between border-t border-zinc-100 pt-3">
            <p className="text-[10px] uppercase tracking-widest text-zinc-400">Powered by Stripe Billing</p>
            <svg width="48" height="20" viewBox="0 0 60 25" aria-label="Stripe" className="opacity-40">
              <text
                x="0"
                y="18"
                fill="#71717a"
                className="text-[15px] font-semibold"
                fontFamily="system-ui, sans-serif"
              >
                stripe
              </text>
            </svg>
          </div>
        </section>
      </main>

      <footer className="shrink-0 border-t border-zinc-200/90 bg-white px-4 py-3.5">
        <div className="mx-auto flex max-w-[1600px] flex-col items-center justify-center gap-1 sm:flex-row sm:gap-2">
          <p className="text-sm font-semibold tabular-nums" style={{ color: ACCENT }}>
            Games × Stripe UBB
          </p>
          <span className="hidden text-zinc-300 sm:inline" aria-hidden>
            ·
          </span>
          <p className="text-xs text-zinc-500">Sandbox · SGD</p>
        </div>
      </footer>
    </div>
  );
}
