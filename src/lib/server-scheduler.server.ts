// Autonomous Server-Side Scheduler Daemon for EagleBABA Workstation
// Executes:
// 1. Exact 09:20:00 IST Static Snapshot capture for major F&O underlyings.
// 2. 60-second headless smart alert heartbeat evaluating signals & dispatching to Telegram.

import { runModularAlertHeartbeat, runSmartAlertHeartbeat } from "./smart-alerts/heartbeat.server";
import { alertJobIds } from "./smart-alerts/modular-alert-schedule";
import { processOptionChainToLtpCalculator } from "./options/ltp-calculator-engine.server";
import { fetchCanonicalOptionChain } from "./option-chain/canonical-snapshot.server";
import { collectOiSession } from "./options/oi-direction-scanner.server";
import { collectScheduledLiquidity } from "./market-data/liquidity-heatmap.server";

const SNAPSHOT_UNDERLYINGS = ["NIFTY", "BANKNIFTY", "FINNIFTY", "SENSEX"] as const;
const IST_DATE_FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  weekday: "short",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export interface IstScheduleParts {
  readonly dateStr: string;
  readonly weekday: string;
  readonly isWeekday: boolean;
  readonly minutesSinceMidnight: number;
}

let isSchedulerRunning = false;
let lastCapturedDate = "";
let oiCollectorStarted = false;

let oiTimer: ReturnType<typeof setInterval> | null = null;
let modularTimer: ReturnType<typeof setInterval> | null = null;
let liquidityTimer: ReturnType<typeof setInterval> | null = null;
let smartAlertTimer: ReturnType<typeof setInterval> | null = null;
let snapshotTimer: ReturnType<typeof setInterval> | null = null;

function logSchedulerError(
  job: string,
  err: unknown,
  context: { readonly collectionType?: string; readonly underlying?: string } = {},
): void {
  const errorCategory = err instanceof Error ? err.name : typeof err;
  console.error("[ServerScheduler] job_error", {
    job,
    collectionType: context.collectionType ?? null,
    underlying: context.underlying ?? null,
    errorCategory,
    timestamp: new Date().toISOString(),
  });
}

function unrefTimer(handle: ReturnType<typeof setInterval>): ReturnType<typeof setInterval> {
  handle.unref?.();
  return handle;
}

/**
 * Extract timezone-aware IST calendar date, weekday, and minutes since midnight
 * using Intl.DateTimeFormat("Asia/Kolkata"), independent of server OS timezone.
 */
export function getIstScheduleParts(now: Date = new Date()): IstScheduleParts {
  const parts = IST_DATE_FORMATTER.formatToParts(now);
  const pick = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  const year = pick("year");
  const month = pick("month");
  const day = pick("day");
  const weekday = pick("weekday");
  const rawHour = Number.parseInt(pick("hour"), 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number.parseInt(pick("minute"), 10);
  return {
    dateStr: `${year}-${month}-${day}`,
    weekday,
    isWeekday: weekday !== "Sat" && weekday !== "Sun",
    minutesSinceMidnight: hour * 60 + minute,
  };
}

export function isPastNineTwentyAmIst(now: Date = new Date()): boolean {
  return getIstScheduleParts(now).minutesSinceMidnight >= 560; // 09:20 AM IST = 560 mins
}

export function ensureOiCollectorStarted(): void {
  if (
    oiCollectorStarted ||
    typeof process === "undefined" ||
    Boolean(process.env.VITEST) ||
    process.env.NODE_ENV === "test"
  ) {
    return;
  }
  oiCollectorStarted = true;
  const collect = () => {
    void collectOiSession().catch((err: unknown) => {
      logSchedulerError("oi_collector", err, { collectionType: "OI_SESSION" });
    });
  };
  collect();
  // 20s heartbeat + per-minute deduplication eliminates timer-drift gaps and retries transient failures.
  oiTimer = unrefTimer(setInterval(collect, 20_000));
}

export function shouldTriggerNineTwentySnapshot(
  now: Date,
  alreadyCapturedDate: string,
): { readonly trigger: boolean; readonly dateStr: string } {
  const parts = getIstScheduleParts(now);
  if (alreadyCapturedDate === parts.dateStr || !parts.isWeekday) {
    return { trigger: false, dateStr: parts.dateStr };
  }
  return {
    trigger: parts.minutesSinceMidnight >= 560,
    dateStr: parts.dateStr,
  };
}

export function ensureServerSchedulerStarted(): void {
  if (typeof process === "undefined" || Boolean(process.env.VITEST) || process.env.NODE_ENV === "test") {
    return;
  }
  if (isSchedulerRunning) {
    return;
  }
  isSchedulerRunning = true;

  console.log("[ServerScheduler] Autonomous background daemon initialized.");
  console.log(`[ServerScheduler] Registered ${alertJobIds.length} modular alert jobs: ${alertJobIds.join(", ")}`);
  void runModularAlertHeartbeat().catch((err: unknown) => {
    logSchedulerError("modular_alert_heartbeat", err, { collectionType: "ALERT_JOB" });
  });
  modularTimer = unrefTimer(
    setInterval(() => {
      void runModularAlertHeartbeat().catch((err: unknown) => {
        logSchedulerError("modular_alert_heartbeat", err, { collectionType: "ALERT_JOB" });
      });
    }, 15_000),
  );

  // OI collection is independent of open browser tabs; the collector guards overlapping runs.
  ensureOiCollectorStarted();

  liquidityTimer = unrefTimer(
    setInterval(() => {
      void collectScheduledLiquidity().catch((err: unknown) => {
        logSchedulerError("liquidity_collector", err, { collectionType: "LIQUIDITY_SNAPSHOT" });
      });
    }, 120_000),
  );

  // 1. 60-Second Headless Smart Alert Heartbeat
  smartAlertTimer = unrefTimer(
    setInterval(() => {
      void runSmartAlertHeartbeat().catch((err: unknown) => {
        logSchedulerError("smart_alert_heartbeat", err, { collectionType: "SMART_ALERT" });
      });
    }, 60_000),
  );

  // 2. 30-Second Check for 09:20 IST Static Snapshot Trigger (timezone-aware Asia/Kolkata)
  snapshotTimer = unrefTimer(
    setInterval(async () => {
      try {
        const check = shouldTriggerNineTwentySnapshot(new Date(), lastCapturedDate);
        if (!check.trigger) return;

        lastCapturedDate = check.dateStr;
        console.log(`[ServerScheduler] Triggering 09:20 AM Static LTP Snapshot for ${check.dateStr}...`);
        for (const sym of SNAPSHOT_UNDERLYINGS) {
          try {
            const res = await fetchCanonicalOptionChain({ underlying: sym });
            if (res.ok && res.snapshot) {
              processOptionChainToLtpCalculator(res.snapshot, "INR", "₹");
            }
          } catch (err: unknown) {
            logSchedulerError("static_0920_snapshot", err, {
              collectionType: "OPTION_CHAIN",
              underlying: sym,
            });
          }
        }
        console.log("[ServerScheduler] 09:20 AM Static Snapshots captured successfully.");
      } catch (err: unknown) {
        logSchedulerError("static_0920_snapshot_loop", err, { collectionType: "OPTION_CHAIN" });
      }
    }, 30_000),
  );
}

/**
 * Safely stop all scheduler timers and reset internal lifecycle state.
 * Safe to call multiple times; allows clean restart.
 */
export function stopScheduler(): void {
  const handles = [oiTimer, modularTimer, liquidityTimer, smartAlertTimer, snapshotTimer];
  for (const h of handles) {
    if (h !== null) clearInterval(h);
  }
  oiTimer = null;
  modularTimer = null;
  liquidityTimer = null;
  smartAlertTimer = null;
  snapshotTimer = null;
  isSchedulerRunning = false;
  oiCollectorStarted = false;
  lastCapturedDate = "";
}
