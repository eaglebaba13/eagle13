import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SCREENER_ALERT_COOLDOWN_MS,
  SCREENER_LATCH_TTL_MS,
  SCREENER_WATCHLIST,
  computeEma,
  computeRsi,
  computeScreenerTargets,
  computeStochasticK,
  computeWilliamsR,
  evaluateIntradayReversal,
  filterScreenerResults,
  formatScreenerConfirmedAlert,
  isScreenerAlertEligible,
  isScreenerPaperSyncEligible,
  markScreenerAlertDispatched,
  reconcileScreenerLatch,
  shouldDispatchScreenerAlert,
  shouldFetch1mForScreenerCandidate,
  sortScreenerResultsSignalsFirst,
  type ScreenerCandle,
  type ScreenerLatchedSetup,
} from "./intradayReversalScreener";
import { NSE_FNO_UNIVERSE } from "./nseFnOUniverse";

function buildDowntrendCandles(
  count: number,
  startPrice: number,
  lastGreen: boolean,
  step = 8,
): ScreenerCandle[] {
  const baseTime = 1_765_000_000_000;
  const out: ScreenerCandle[] = [];
  let px = startPrice;
  for (let i = 0; i < count - 1; i++) {
    const open = px;
    const close = px - step;
    out.push({
      timeMs: baseTime + i * 300_000,
      open,
      high: open + 2,
      low: close - 2,
      close,
    });
    px = close;
  }
  const lastOpen = px - 2;
  const lastClose = lastGreen ? lastOpen + 4 : lastOpen - 6;
  out.push({
    timeMs: baseTime + (count - 1) * 300_000,
    open: lastOpen,
    high: Math.max(lastOpen, lastClose) + 1,
    low: Math.min(lastOpen, lastClose) - 3,
    close: lastClose,
  });
  return out;
}

function buildUptrendCandles(count: number, startPrice: number, lastRed: boolean): ScreenerCandle[] {
  const baseTime = 1_765_000_000_000;
  const out: ScreenerCandle[] = [];
  let px = startPrice;
  for (let i = 0; i < count - 1; i++) {
    const open = px;
    const close = px + 8;
    out.push({
      timeMs: baseTime + i * 300_000,
      open,
      high: close + 2,
      low: open - 2,
      close,
    });
    px = close;
  }
  const lastOpen = px + 2;
  const lastClose = lastRed ? lastOpen - 4 : lastOpen + 6;
  out.push({
    timeMs: baseTime + (count - 1) * 300_000,
    open: lastOpen,
    high: Math.max(lastOpen, lastClose) + 3,
    low: Math.min(lastOpen, lastClose) - 1,
    close: lastClose,
  });
  return out;
}

function build1mTrendingCandles(count: number, direction: "UP" | "DOWN"): ScreenerCandle[] {
  const baseTime = 1_765_000_000_000;
  const out: ScreenerCandle[] = [];
  let px = 24000;
  for (let i = 0; i < count; i++) {
    const delta = direction === "UP" ? 3 : -3;
    const open = px;
    const close = px + delta;
    out.push({
      timeMs: baseTime + i * 60_000,
      open,
      high: Math.max(open, close) + 1,
      low: Math.min(open, close) - 1,
      close,
    });
    px = close;
  }
  return out;
}

describe("EagleBABA Multi-Asset Intraday Reversal Screener", () => {
  it("computes RSI(14), Stochastic %K(14,3), Williams %R(14), and EMA(5/15/50)", () => {
    const down = buildDowntrendCandles(25, 24500, true);
    const rsi = computeRsi(down.map((c) => c.close), 14);
    const stoch = computeStochasticK(down, 14, 3);
    const wr = computeWilliamsR(down, 14);

    expect(rsi).not.toBeNull();
    expect(rsi!).toBeLessThan(30);
    expect(stoch).not.toBeNull();
    expect(stoch!).toBeLessThan(20);
    expect(wr).not.toBeNull();
    expect(wr!).toBeLessThan(-80);

    const up1m = build1mTrendingCandles(60, "UP").map((c) => c.close);
    const ema5 = computeEma(up1m, 5)!;
    const ema15 = computeEma(up1m, 15)!;
    const ema50 = computeEma(up1m, 50)!;
    expect(ema5).toBeGreaterThan(ema15);
    expect(ema15).toBeGreaterThan(ema50);
  });

  it("enforces triple-oscillator + green/red 5m reversal candle gating", () => {
    const niftySpec = SCREENER_WATCHLIST.find((s) => s.symbol === "NIFTY50")!;

    const bullishGreen = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildDowntrendCandles(25, 24500, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    expect(bullishGreen.reversalDirection).toBe("BULLISH_REVERSAL");
    expect(bullishGreen.candle5mColor).toBe("GREEN");
    expect(bullishGreen.emaStatus).toBe("CONFIRMED_BUY");
    expect(bullishGreen.slGuardrailFlag).toBe("TIGHT_BELOW_15PT");

    // Wide swing low (> 25 pts below close) triggers EXCEEDS_NIFTY_25PT_CAP
    const wide5m = buildDowntrendCandles(25, 24500, true);
    wide5m[wide5m.length - 1] = {
      ...wide5m[wide5m.length - 1],
      low: wide5m[wide5m.length - 1].close - 32,
      high: wide5m[wide5m.length - 1].high + 0,
    };
    // With step=8, swing low in last 5 bars is ~7 pts; verify tight guardrail:
    // Now test a 32-pt wick on the last bar while keeping close near the bar's low:
    const wideWick5m = buildDowntrendCandles(25, 25000, true, 30);
    wideWick5m[wideWick5m.length - 2] = {
      ...wideWick5m[wideWick5m.length - 2],
      low: wideWick5m[wideWick5m.length - 1].close - 30,
    };
    const wideBullish = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: wideWick5m,
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    expect(wideBullish.reversalDirection).toBe("BULLISH_REVERSAL");
    expect(wideBullish.slGuardrailFlag).toBe("EXCEEDS_NIFTY_25PT_CAP");

    const oversoldRed = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildDowntrendCandles(25, 24500, false),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    expect(oversoldRed.candle5mColor).toBe("RED");
    expect(oversoldRed.reversalDirection).toBe("NEUTRAL");

    const bearishRed = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildUptrendCandles(25, 23800, true),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
    });
    expect(bearishRed.reversalDirection).toBe("BEARISH_REVERSAL");
    expect(bearishRed.candle5mColor).toBe("RED");
    expect(bearishRed.emaStatus).toBe("CONFIRMED_SELL");

    const overboughtGreen = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildUptrendCandles(25, 23800, false),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
    });
    expect(overboughtGreen.candle5mColor).toBe("GREEN");
    expect(overboughtGreen.reversalDirection).toBe("NEUTRAL");
  });

  it("returns WATCH_1M_EMA when 1m 5/15/50 EMA is not aligned or unavailable", () => {
    const btcSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "BTCUSDT")!;
    const res = evaluateIntradayReversal({
      spec: btcSpec,
      candles5m: buildDowntrendCandles(25, 95000, true),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
    });
    expect(res.reversalDirection).toBe("BULLISH_REVERSAL");
    expect(res.emaStatus).toBe("WATCH_1M_EMA");
  });

  it("filters across all 5 asset buckets and direction filters", () => {
    const buckets = new Set(SCREENER_WATCHLIST.map((s) => s.bucket));
    expect(buckets).toEqual(new Set(["INDEX", "F&O", "GOLD", "SILVER", "BTC"]));

    const nifty = evaluateIntradayReversal({
      spec: SCREENER_WATCHLIST.find((s) => s.symbol === "NIFTY50")!,
      candles5m: buildDowntrendCandles(25, 24500, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    const gold = evaluateIntradayReversal({
      spec: SCREENER_WATCHLIST.find((s) => s.symbol === "GOLD")!,
      candles5m: buildUptrendCandles(25, 2600, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    const btc = evaluateIntradayReversal({
      spec: SCREENER_WATCHLIST.find((s) => s.symbol === "BTCUSDT")!,
      candles5m: buildDowntrendCandles(25, 95000, false),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });

    const all = [nifty, gold, btc];
    expect(filterScreenerResults(all, "GOLD", "ALL").map((r) => r.symbol)).toEqual(["GOLD"]);
    expect(filterScreenerResults(all, "ALL", "BULLISH_REVERSAL").map((r) => r.symbol)).toEqual(["NIFTY50"]);
    expect(filterScreenerResults(all, "ALL", "BEARISH_REVERSAL").map((r) => r.symbol)).toEqual(["GOLD"]);
    expect(filterScreenerResults(all, "ALL", "CONFIRMED_1M_EMA").map((r) => r.symbol)).toEqual(["NIFTY50"]);
  });

  it("loads complete NSE F&O universe (>= 150 unique symbols) and supports signals-first sorting & search", () => {
    const fnoItems = SCREENER_WATCHLIST.filter((s) => s.bucket === "F&O");
    const uniqueFno = new Set(fnoItems.map((s) => s.symbol));
    expect(NSE_FNO_UNIVERSE.length).toBeGreaterThanOrEqual(150);
    expect(uniqueFno.size).toBe(NSE_FNO_UNIVERSE.length);
    expect(uniqueFno.size).toBeGreaterThanOrEqual(150);

    const niftySpec = SCREENER_WATCHLIST.find((s) => s.symbol === "NIFTY50")!;
    const relSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "RELIANCE")!;
    const btcSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "BTCUSDT")!;

    const neutral = evaluateIntradayReversal({
      spec: btcSpec,
      candles5m: buildDowntrendCandles(25, 95000, false),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    const unconfirmedReversal = evaluateIntradayReversal({
      spec: relSpec,
      candles5m: buildDowntrendCandles(25, 2500, true),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
    });
    const confirmedReversal = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildDowntrendCandles(25, 24500, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });

    const sorted = sortScreenerResultsSignalsFirst([neutral, unconfirmedReversal, confirmedReversal]);
    expect(sorted.map((r) => r.symbol)).toEqual(["NIFTY50", "RELIANCE", "BTCUSDT"]);

    const searchHits = filterScreenerResults(sorted, "ALL", "ALL", "rel");
    expect(searchHits.map((r) => r.symbol)).toEqual(["RELIANCE"]);
  });

  it("ignores trailing flat LTP-only tick so 5m GREEN/RED/DOJI classifies accurately", () => {
    const relSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "RELIANCE")!;
    const base5m = buildDowntrendCandles(25, 2500, true);
    const liveTickPrice = base5m[base5m.length - 1].close + 0.5;
    const withFlatTrailingTick: ScreenerCandle[] = [
      ...base5m,
      {
        timeMs: base5m[base5m.length - 1].timeMs + 120_000,
        open: liveTickPrice,
        high: liveTickPrice,
        low: liveTickPrice,
        close: liveTickPrice,
      },
    ];

    const res = evaluateIntradayReversal({
      spec: relSpec,
      candles5m: withFlatTrailingTick,
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    expect(res.candle5mColor).toBe("GREEN");
    expect(res.reversalDirection).toBe("BULLISH_REVERSAL");
    expect(res.ltp).toBe(Math.round(liveTickPrice * 100) / 100);

    // True DOJI (open === close on a real completed 5m candle with high > low) stays DOJI
    const trueDoji5m = buildDowntrendCandles(25, 2500, true);
    const last = trueDoji5m[trueDoji5m.length - 1];
    trueDoji5m[trueDoji5m.length - 1] = {
      ...last,
      close: last.open,
      high: last.open + 3,
      low: last.open - 3,
    };
    const dojiRes = evaluateIntradayReversal({
      spec: relSpec,
      candles5m: trueDoji5m,
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    expect(dojiRes.candle5mColor).toBe("DOJI");
    expect(dojiRes.reversalDirection).toBe("NEUTRAL");
  });

  it("gates 1m fetching to extreme RSI candidates and sorts LIVE rows above UNAVAILABLE", () => {
    const oversold5m = buildDowntrendCandles(25, 24500, true);
    const overbought5m = buildUptrendCandles(25, 23800, true);
    const baseTime = 1_765_000_000_000;
    const flatMid5m: ScreenerCandle[] = Array.from({ length: 25 }, (_, i) => ({
      timeMs: baseTime + i * 300_000,
      open: 100 + (i % 2 === 0 ? 1 : -1),
      high: 102,
      low: 98,
      close: 100 + (i % 2 === 0 ? -1 : 1),
    }));

    expect(shouldFetch1mForScreenerCandidate(oversold5m)).toBe(true);
    expect(shouldFetch1mForScreenerCandidate(overbought5m)).toBe(true);
    expect(shouldFetch1mForScreenerCandidate(flatMid5m)).toBe(false);

    const niftySpec = SCREENER_WATCHLIST.find((s) => s.symbol === "NIFTY50")!;
    const relSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "RELIANCE")!;
    const liveRow = evaluateIntradayReversal({
      spec: relSpec,
      candles5m: flatMid5m,
      candles1m: [],
      marketStatus: "LIVE",
    });
    const unavailableRow = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: [],
      candles1m: [],
      marketStatus: "UNAVAILABLE",
    });

    const sorted = sortScreenerResultsSignalsFirst([unavailableRow, liveRow]);
    expect(sorted.map((r) => r.symbol)).toEqual(["RELIANCE", "NIFTY50"]);
  });

  it("triggers alerts ONLY on CONFIRMED_BUY/CONFIRMED_SELL with 15-minute cooldown deduplication", () => {
    const niftySpec = SCREENER_WATCHLIST.find((s) => s.symbol === "NIFTY50")!;
    const btcSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "BTCUSDT")!;

    const confirmedBuy = evaluateIntradayReversal({
      spec: niftySpec,
      candles5m: buildDowntrendCandles(25, 24500, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });
    const watchOnly = evaluateIntradayReversal({
      spec: btcSpec,
      candles5m: buildDowntrendCandles(25, 95000, true),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
    });
    const neutral = evaluateIntradayReversal({
      spec: btcSpec,
      candles5m: buildDowntrendCandles(25, 95000, false),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
    });

    expect(isScreenerAlertEligible(confirmedBuy)).toBe(true);
    expect(isScreenerAlertEligible(watchOnly)).toBe(false);
    expect(isScreenerAlertEligible(neutral)).toBe(false);

    const cooldown = new Map<string, number>();
    const t0 = 1_765_000_000_000;
    expect(shouldDispatchScreenerAlert(cooldown, confirmedBuy, t0)).toBe(true);
    expect(shouldDispatchScreenerAlert(cooldown, watchOnly, t0)).toBe(false);
    expect(shouldDispatchScreenerAlert(cooldown, neutral, t0)).toBe(false);

    markScreenerAlertDispatched(cooldown, confirmedBuy, t0);
    // Within 15-minute cooldown: suppressed
    expect(shouldDispatchScreenerAlert(cooldown, confirmedBuy, t0 + 5 * 60_000)).toBe(false);
    // After 15-minute cooldown: eligible again
    expect(
      shouldDispatchScreenerAlert(cooldown, confirmedBuy, t0 + SCREENER_ALERT_COOLDOWN_MS + 1000),
    ).toBe(true);

    const msg = formatScreenerConfirmedAlert(confirmedBuy, "2026-12-16T12:20:00+05:30");
    expect(msg).toContain("[SCREENER 1M CONFIRMED]");
    expect(msg).toContain("NIFTY50");
    expect(msg).toContain("BULLISH");
    expect(msg).toContain("TP1 (1.5R)");
    expect(msg).toContain("TP2 (2.5R)");
    expect(msg).toContain("Trail: 1m 5/15 EMA");
  });

  it("computes TP1 (1.5R) & TP2 (2.5R), shifts SL to breakeven at TP1, and closes on BE_EXIT or TP2_HIT", () => {
    const bullTargets = computeScreenerTargets(100, 96, "BULLISH_REVERSAL");
    expect(bullTargets).toEqual({ tp1: 106, tp2: 110 });
    const bearTargets = computeScreenerTargets(120, 124, "BEARISH_REVERSAL");
    expect(bearTargets).toEqual({ tp1: 114, tp2: 110 });

    const cescSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "CESC")!;
    const t0 = 1_765_000_000_000;
    const baseTrigger = evaluateIntradayReversal({
      spec: cescSpec,
      candles5m: buildDowntrendCandles(25, 140, true),
      candles1m: build1mTrendingCandles(60, "DOWN"),
      marketStatus: "LIVE",
      nowMs: t0,
    });
    expect(baseTrigger.reversalDirection).toBe("BULLISH_REVERSAL");

    // Registry A: confirm BUY, touch TP1 (1.5R) -> BE SHIFT, then pull back to entry -> BE_EXIT
    const regBe = new Map<string, ScreenerLatchedSetup>();
    reconcileScreenerLatch(regBe, baseTrigger, t0);
    const alignedBuy = {
      ...baseTrigger,
      reversalDirection: "NEUTRAL" as const,
      ltp: 100,
      ema5: 101,
      ema15: 100,
      ema50: 99,
    };
    const confirmed = reconcileScreenerLatch(regBe, alignedBuy, t0 + 60_000);
    expect(confirmed.emaStatus).toBe("CONFIRMED_BUY");
    expect(confirmed.tp1).toBeGreaterThan(100);
    expect(confirmed.tp2).toBeGreaterThan(confirmed.tp1!);
    expect(confirmed.beTrailActive).toBe(false);
    expect(confirmed.trailStatus).toBe("ACTIVE");

    const touchedTp1 = reconcileScreenerLatch(
      regBe,
      { ...alignedBuy, ltp: confirmed.tp1! },
      t0 + 120_000,
    );
    expect(touchedTp1.beTrailActive).toBe(true);
    expect(touchedTp1.activeSl).toBe(100);
    expect(touchedTp1.trailStatus).toBe("BE SHIFT");

    const beStopped = reconcileScreenerLatch(
      regBe,
      { ...alignedBuy, ltp: 100 },
      t0 + 180_000,
    );
    expect(beStopped.isLatched).toBe(false);
    expect(beStopped.closedEvent?.exitReason).toBe("BE_EXIT");
    expect(beStopped.closedEvent?.beMoved).toBe(true);

    // Registry B: confirm BUY, hit TP2 (2.5R) directly -> TP2_HIT
    const regTp2 = new Map<string, ScreenerLatchedSetup>();
    reconcileScreenerLatch(regTp2, baseTrigger, t0);
    const conf2 = reconcileScreenerLatch(regTp2, alignedBuy, t0 + 60_000);
    const tp2Hit = reconcileScreenerLatch(
      regTp2,
      { ...alignedBuy, ltp: conf2.tp2! },
      t0 + 120_000,
    );
    expect(tp2Hit.isLatched).toBe(false);
    expect(tp2Hit.closedEvent?.exitReason).toBe("TP2_HIT");
    expect(tp2Hit.closedEvent?.pnlPct).toBeGreaterThan(0);
  });

  it("latches 5m Bearish Reversal after RSI cools, promotes on 1m EMA alignment, and auto-clears on SL or EMA crossback", () => {
    const cescSpec = SCREENER_WATCHLIST.find((s) => s.symbol === "CESC")!;
    const registry = new Map<string, ScreenerLatchedSetup>();
    const t0 = 1_765_000_000_000;

    // Step 1: 5m Bearish Reversal fires (RSI > 70, Stoch > 80, %R > -20, RED candle), 1m EMA not aligned yet
    const initialBear = evaluateIntradayReversal({
      spec: cescSpec,
      candles5m: buildUptrendCandles(25, 110, true),
      candles1m: build1mTrendingCandles(60, "UP"),
      marketStatus: "LIVE",
      nowMs: t0,
    });
    expect(initialBear.reversalDirection).toBe("BEARISH_REVERSAL");
    expect(initialBear.emaStatus).toBe("WATCH_1M_EMA");

    const latched = reconcileScreenerLatch(registry, initialBear, t0);
    expect(latched.isLatched).toBe(true);
    expect(latched.lifecycleStage).toBe("WATCH_LATCHED");
    expect(latched.emaStatus).toBe("WATCH_1M_EMA");
    expect(latched.triggeredAtIst).toBeTruthy();

    // Step 2: 10 minutes later, price dropped and 5m oscillators cooled to NEUTRAL (RSI ~38), 1m EMA still not aligned
    const cooledNeutral = {
      ...initialBear,
      ltp: 127.6,
      rsi14: 38.2,
      stochK: 42.0,
      williamsR14: -55.0,
      reversalDirection: "NEUTRAL" as const,
      ema5: 127.9,
      ema15: 127.8,
      ema50: 128.1,
      emaStatus: "NEUTRAL" as const,
      suggestedSl: null,
    };
    const stillLatched = reconcileScreenerLatch(registry, cooledNeutral, t0 + 10 * 60_000);
    expect(stillLatched.isLatched).toBe(true);
    expect(stillLatched.reversalDirection).toBe("BEARISH_REVERSAL");
    expect(stillLatched.emaStatus).toBe("WATCH_1M_EMA");
    expect(stillLatched.lifecycleStage).toBe("WATCH_LATCHED");

    // Step 3: Within 45m latch window, 1m EMA 5 < 15 < 50 aligns -> promotes to CONFIRMED_SELL
    const alignedShort = {
      ...cooledNeutral,
      ltp: 127.4,
      ema5: 127.3,
      ema15: 127.6,
      ema50: 128.0,
    };
    const confirmed = reconcileScreenerLatch(registry, alignedShort, t0 + 15 * 60_000);
    expect(confirmed.emaStatus).toBe("CONFIRMED_SELL");
    expect(confirmed.lifecycleStage).toBe("ACTIVE");
    expect(confirmed.entryPrice).toBe(127.4);
    expect(confirmed.confirmedAtIst).toBeTruthy();
    expect(isScreenerAlertEligible(confirmed)).toBe(true);

    // Step 4: Price drops further -> stays ACTIVE with positive P&L %
    const profitable = reconcileScreenerLatch(
      registry,
      { ...alignedShort, ltp: 126.13 },
      t0 + 25 * 60_000,
    );
    expect(profitable.emaStatus).toBe("CONFIRMED_SELL");
    expect(profitable.lifecycleStage).toBe("ACTIVE");
    expect(profitable.livePnlPct).toBeGreaterThan(0);

    // Step 5a: Auto-clears on 1m EMA 5 > 15 crossback (EMA_EXIT)
    const emaExited = reconcileScreenerLatch(
      registry,
      { ...alignedShort, ema5: 127.7, ema15: 127.5 },
      t0 + 30 * 60_000,
    );
    expect(emaExited.isLatched).toBe(false);
    expect(emaExited.lifecycleStage).toBe("IDLE");
    expect(emaExited.emaStatus).toBe("NEUTRAL");
    expect(registry.size).toBe(0);

    // Step 5b: Also verify SL_HIT auto-clear and 45m watch expiry
    const regSl = new Map<string, ScreenerLatchedSetup>();
    const latSl = reconcileScreenerLatch(regSl, initialBear, t0);
    reconcileScreenerLatch(regSl, alignedShort, t0 + 5 * 60_000);
    const slHitCleared = reconcileScreenerLatch(
      regSl,
      { ...alignedShort, ltp: (latSl.suggestedSl ?? 999) + 1 },
      t0 + 10 * 60_000,
    );
    expect(slHitCleared.isLatched).toBe(false);
    expect(slHitCleared.lifecycleStage).toBe("IDLE");

    const regExp = new Map<string, ScreenerLatchedSetup>();
    reconcileScreenerLatch(regExp, initialBear, t0);
    const expired = reconcileScreenerLatch(regExp, cooledNeutral, t0 + SCREENER_LATCH_TTL_MS + 1000);
    expect(expired.isLatched).toBe(false);
    expect(expired.lifecycleStage).toBe("IDLE");
  });

  it("blocks raw INDEX symbols and F&O ban / upcoming-in-ban stocks from SCREENER_1M paper trade sync", () => {
    const blockedFo = new Set(["SAIL", "KAYNES"]);
    expect(isScreenerPaperSyncEligible("SENSEX", "INDEX", blockedFo)).toBe(false);
    expect(isScreenerPaperSyncEligible("NIFTY50", "INDEX", blockedFo)).toBe(false);
    expect(isScreenerPaperSyncEligible("SENSEX", "F&O", blockedFo)).toBe(false);
    expect(isScreenerPaperSyncEligible("SAIL", "F&O", blockedFo)).toBe(false);
    expect(isScreenerPaperSyncEligible("KAYNES", "F&O", blockedFo)).toBe(false);
    expect(isScreenerPaperSyncEligible("CESC", "F&O", blockedFo)).toBe(true);
    expect(isScreenerPaperSyncEligible("RELIANCE", "F&O", blockedFo)).toBe(true);
  });

  it("contains zero external creator or third-party scanner branding", () => {
    const engineCode = readFileSync(
      resolve(__dirname, "intradayReversalScreener.ts"),
      "utf8",
    ).toLowerCase();
    const routeCode = readFileSync(
      resolve(__dirname, "../../routes/screener.tsx"),
      "utf8",
    ).toLowerCase();
    const forbidden = ["chartink", "tradingview", "streak", "power of stocks", "boomtrade", "ict", "youtuber"];
    for (const term of forbidden) {
      if (term === "ict") {
        // Screener isolation check: ensure no ICT strategy mixing in route
        expect(routeCode).not.toContain("ict");
      } else {
        expect(engineCode).not.toContain(term);
        expect(routeCode).not.toContain(term);
      }
    }
  });
});
