import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SCREENER_WATCHLIST,
  computeEma,
  computeRsi,
  computeStochasticK,
  computeWilliamsR,
  evaluateIntradayReversal,
  filterScreenerResults,
  type ScreenerCandle,
} from "./intradayReversalScreener";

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
