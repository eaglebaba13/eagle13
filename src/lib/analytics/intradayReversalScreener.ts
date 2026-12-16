/**
 * EagleBABA Multi-Asset Intraday Reversal Screener
 *
 * Pure deterministic 5m Triple-Oscillator (RSI 14, Stochastic %K 14/3, Williams %R 14)
 * + 1m EMA (5 / 15 / 50) execution confirmation engine.
 *
 * Strictly isolated from ICT/VWAP engines and protected mathematical files.
 * Research & scanning only — no broker order execution.
 */

import { NSE_FNO_UNIVERSE } from "./nseFnOUniverse";

export type ScreenerAssetBucket = "INDEX" | "F&O" | "GOLD" | "SILVER" | "BTC";

export type ScreenerDirectionFilter =
  | "ALL"
  | "BULLISH_REVERSAL"
  | "BEARISH_REVERSAL"
  | "CONFIRMED_1M_EMA";

export type ReversalDirection = "BULLISH_REVERSAL" | "BEARISH_REVERSAL" | "NEUTRAL";

export type EmaConfirmationStatus =
  | "CONFIRMED_BUY"
  | "CONFIRMED_SELL"
  | "WATCH_1M_EMA"
  | "NEUTRAL";

export type MarketSessionStatus = "LIVE" | "MARKET_CLOSED" | "UNAVAILABLE";

export interface ScreenerCandle {
  readonly timeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume?: number;
}

export interface ScreenerInstrumentSpec {
  readonly symbol: string;
  readonly displayName: string;
  readonly bucket: ScreenerAssetBucket;
  readonly liveChartSymbol: string;
  readonly yahooSymbol?: string;
  readonly binanceSymbol?: string;
  readonly maxSlPct: number;
}

export const SCREENER_WATCHLIST: readonly ScreenerInstrumentSpec[] = [
  // INDEX
  { symbol: "NIFTY50", displayName: "NIFTY 50", bucket: "INDEX", liveChartSymbol: "NIFTY50", yahooSymbol: "^NSEI", maxSlPct: 0.25 },
  { symbol: "BANKNIFTY", displayName: "BANK NIFTY", bucket: "INDEX", liveChartSymbol: "BANKNIFTY", yahooSymbol: "^NSEBANK", maxSlPct: 0.35 },
  { symbol: "FINNIFTY", displayName: "FIN NIFTY", bucket: "INDEX", liveChartSymbol: "FINNIFTY", yahooSymbol: "NIFTY_FIN_SERVICE.NS", maxSlPct: 0.35 },
  { symbol: "SENSEX", displayName: "SENSEX", bucket: "INDEX", liveChartSymbol: "SENSEX", yahooSymbol: "^BSESN", maxSlPct: 0.35 },
  // F&O (Full Active NSE F&O Universe)
  ...NSE_FNO_UNIVERSE.map(
    (eq): ScreenerInstrumentSpec => ({
      symbol: eq.symbol,
      displayName: eq.displayName,
      bucket: "F&O",
      liveChartSymbol: eq.symbol,
      yahooSymbol: eq.yahooSymbol,
      maxSlPct: 1.5,
    }),
  ),
  // GOLD
  { symbol: "GOLD", displayName: "GOLD (XAU)", bucket: "GOLD", liveChartSymbol: "GOLD", yahooSymbol: "GC=F", binanceSymbol: "PAXGUSDT", maxSlPct: 0.8 },
  // SILVER
  { symbol: "SILVER", displayName: "SILVER (XAG)", bucket: "SILVER", liveChartSymbol: "SILVER", yahooSymbol: "SI=F", maxSlPct: 1.0 },
  // BTC
  { symbol: "BTCUSDT", displayName: "BTC / USDT", bucket: "BTC", liveChartSymbol: "BTCUSDT", binanceSymbol: "BTCUSDT", maxSlPct: 1.2 },
] as const;

export interface ScreenerScanResult {
  readonly symbol: string;
  readonly displayName: string;
  readonly bucket: ScreenerAssetBucket;
  readonly liveChartSymbol: string;
  readonly marketStatus: MarketSessionStatus;
  readonly ltp: number | null;
  readonly rsi14: number | null;
  readonly stochK: number | null;
  readonly williamsR14: number | null;
  readonly candle5mColor: "GREEN" | "RED" | "DOJI" | null;
  readonly reversalDirection: ReversalDirection;
  readonly ema5: number | null;
  readonly ema15: number | null;
  readonly ema50: number | null;
  readonly emaStatus: EmaConfirmationStatus;
  readonly suggestedSl: number | null;
  readonly slDistance: number | null;
  readonly slPct: number | null;
  readonly slGuardrailFlag: "OK" | "EXCEEDS_NIFTY_25PT_CAP" | "TIGHT_BELOW_15PT" | "EXCEEDS_PCT_CAP" | null;
  readonly candleTimeIso: string | null;
}

export interface ScreenerAlertStatus {
  readonly enabled: boolean;
  readonly lastDispatchedAtIst: string | null;
  readonly lastAlertLabel: string | null;
  readonly totalDispatched: number;
}

export interface ScreenerSnapshot {
  readonly title: string;
  readonly generatedAtIst: string;
  readonly results: readonly ScreenerScanResult[];
  readonly alertStatus?: ScreenerAlertStatus;
}

export function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

/** Compute Wilder RSI(period) on close prices. Returns null if insufficient bars. */
export function computeRsi(closes: readonly number[], period = 14): number | null {
  if (closes.length < period + 1) return null;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff >= 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return round2(100 - 100 / (1 + rs));
}

/** Compute Stochastic %K(period, smoothK=3) on OHLC bars. */
export function computeStochasticK(
  candles: readonly ScreenerCandle[],
  period = 14,
  smoothK = 3,
): number | null {
  if (candles.length < period + smoothK - 1) return null;
  const rawKs: number[] = [];
  for (let i = period - 1; i < candles.length; i++) {
    let highestHigh = -Infinity;
    let lowestLow = Infinity;
    for (let j = i - period + 1; j <= i; j++) {
      if (candles[j].high > highestHigh) highestHigh = candles[j].high;
      if (candles[j].low < lowestLow) lowestLow = candles[j].low;
    }
    const span = highestHigh - lowestLow;
    const rawK = span <= 0 ? 50 : ((candles[i].close - lowestLow) / span) * 100;
    rawKs.push(rawK);
  }
  const tail = rawKs.slice(-smoothK);
  const avg = tail.reduce((acc, v) => acc + v, 0) / tail.length;
  return round2(avg);
}

/** Compute Williams %R(period) on OHLC bars (-100 to 0). */
export function computeWilliamsR(candles: readonly ScreenerCandle[], period = 14): number | null {
  if (candles.length < period) return null;
  const window = candles.slice(-period);
  let highestHigh = -Infinity;
  let lowestLow = Infinity;
  for (const bar of window) {
    if (bar.high > highestHigh) highestHigh = bar.high;
    if (bar.low < lowestLow) lowestLow = bar.low;
  }
  const span = highestHigh - lowestLow;
  if (span <= 0) return -50;
  const close = window[window.length - 1].close;
  return round2(((highestHigh - close) / span) * -100);
}

/** Compute latest Exponential Moving Average for a series. */
export function computeEma(values: readonly number[], period: number): number | null {
  if (values.length < period || period <= 0) return null;
  const k = 2 / (period + 1);
  let ema = values.slice(0, period).reduce((sum, v) => sum + v, 0) / period;
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return round2(ema);
}

/** Determine whether an asset bucket's primary market is open at the given IST time. */
export function getBucketMarketStatus(
  bucket: ScreenerAssetBucket,
  nowMs: number = Date.now(),
): MarketSessionStatus {
  if (bucket === "BTC") return "LIVE";

  // Convert to IST (+05:30)
  const ist = new Date(nowMs + 19_800_000);
  const day = ist.getUTCDay(); // 0 = Sun, 6 = Sat
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();

  if (bucket === "INDEX" || bucket === "F&O") {
    if (day === 0 || day === 6) return "MARKET_CLOSED";
    return mins >= 9 * 60 + 15 && mins <= 15 * 60 + 30 ? "LIVE" : "MARKET_CLOSED";
  }

  // GOLD & SILVER (MCX 09:00-23:30 IST weekdays; global XAU/XAG Mon-Fri)
  if (day === 0 || day === 6) return "MARKET_CLOSED";
  return mins >= 9 * 60 && mins <= 23 * 60 + 30 ? "LIVE" : "MARKET_CLOSED";
}

/** Evaluate 5m triple-oscillator reversal + 1m 5/15/50 EMA confirmation for one instrument. */
export function evaluateIntradayReversal(args: {
  spec: ScreenerInstrumentSpec;
  candles5m: readonly ScreenerCandle[];
  candles1m: readonly ScreenerCandle[];
  marketStatus?: MarketSessionStatus;
  nowMs?: number;
}): ScreenerScanResult {
  const { spec, candles5m, candles1m } = args;
  const marketStatus = args.marketStatus ?? getBucketMarketStatus(spec.bucket, args.nowMs);

  if (candles5m.length < 16) {
    return {
      symbol: spec.symbol,
      displayName: spec.displayName,
      bucket: spec.bucket,
      liveChartSymbol: spec.liveChartSymbol,
      marketStatus: candles5m.length === 0 ? (marketStatus === "LIVE" ? "UNAVAILABLE" : marketStatus) : marketStatus,
      ltp: candles5m.length > 0 ? round2(candles5m[candles5m.length - 1].close) : null,
      rsi14: null,
      stochK: null,
      williamsR14: null,
      candle5mColor: null,
      reversalDirection: "NEUTRAL",
      ema5: null,
      ema15: null,
      ema50: null,
      emaStatus: "NEUTRAL",
      suggestedSl: null,
      slDistance: null,
      slPct: null,
      slGuardrailFlag: null,
      candleTimeIso: null,
    };
  }

  const rawLast = candles5m[candles5m.length - 1];
  const isTrailingFlatTick =
    candles5m.length >= 17 &&
    rawLast.open === rawLast.close &&
    rawLast.high === rawLast.low &&
    rawLast.open === rawLast.high &&
    candles5m[candles5m.length - 2].high > candles5m[candles5m.length - 2].low;

  const evalCandles5m = isTrailingFlatTick ? candles5m.slice(0, -1) : candles5m;
  const last5m = evalCandles5m[evalCandles5m.length - 1];
  const closes5m = evalCandles5m.map((c) => c.close);
  const rsi14 = computeRsi(closes5m, 14);
  const stochK = computeStochasticK(evalCandles5m, 14, 3);
  const williamsR14 = computeWilliamsR(evalCandles5m, 14);

  const candle5mColor: "GREEN" | "RED" | "DOJI" =
    last5m.close > last5m.open ? "GREEN" : last5m.close < last5m.open ? "RED" : "DOJI";

  let reversalDirection: ReversalDirection = "NEUTRAL";
  if (
    rsi14 !== null &&
    stochK !== null &&
    williamsR14 !== null &&
    rsi14 < 30 &&
    stochK < 20 &&
    williamsR14 < -80 &&
    candle5mColor === "GREEN"
  ) {
    reversalDirection = "BULLISH_REVERSAL";
  } else if (
    rsi14 !== null &&
    stochK !== null &&
    williamsR14 !== null &&
    rsi14 > 70 &&
    stochK > 80 &&
    williamsR14 > -20 &&
    candle5mColor === "RED"
  ) {
    reversalDirection = "BEARISH_REVERSAL";
  }

  const closes1m = candles1m.map((c) => c.close);
  const ema5 = computeEma(closes1m, 5);
  const ema15 = computeEma(closes1m, 15);
  const ema50 = computeEma(closes1m, 50);

  let emaStatus: EmaConfirmationStatus = "NEUTRAL";
  if (reversalDirection === "BULLISH_REVERSAL") {
    emaStatus =
      ema5 !== null && ema15 !== null && ema50 !== null && ema5 > ema15 && ema15 > ema50
        ? "CONFIRMED_BUY"
        : "WATCH_1M_EMA";
  } else if (reversalDirection === "BEARISH_REVERSAL") {
    emaStatus =
      ema5 !== null && ema15 !== null && ema50 !== null && ema5 < ema15 && ema15 < ema50
        ? "CONFIRMED_SELL"
        : "WATCH_1M_EMA";
  }

  // Structural invalidation SL from recent swing low/high on 5m (last 5 bars)
  const ltp = round2(rawLast.close);
  let suggestedSl: number | null = null;
  let slDistance: number | null = null;
  let slPct: number | null = null;
  let slGuardrailFlag: ScreenerScanResult["slGuardrailFlag"] = null;

  if (reversalDirection !== "NEUTRAL") {
    const swingWindow = evalCandles5m.slice(-5);
    suggestedSl =
      reversalDirection === "BULLISH_REVERSAL"
        ? round2(Math.min(...swingWindow.map((b) => b.low)))
        : round2(Math.max(...swingWindow.map((b) => b.high)));
    slDistance = round2(Math.abs(ltp - suggestedSl));
    slPct = ltp > 0 ? round2((slDistance / ltp) * 100) : null;

    if (spec.symbol === "NIFTY50") {
      if (slDistance > 25) slGuardrailFlag = "EXCEEDS_NIFTY_25PT_CAP";
      else if (slDistance < 15) slGuardrailFlag = "TIGHT_BELOW_15PT";
      else slGuardrailFlag = "OK";
    } else if (slPct !== null && slPct > spec.maxSlPct) {
      slGuardrailFlag = "EXCEEDS_PCT_CAP";
    } else {
      slGuardrailFlag = "OK";
    }
  }

  return {
    symbol: spec.symbol,
    displayName: spec.displayName,
    bucket: spec.bucket,
    liveChartSymbol: spec.liveChartSymbol,
    marketStatus,
    ltp,
    rsi14,
    stochK,
    williamsR14,
    candle5mColor,
    reversalDirection,
    ema5,
    ema15,
    ema50,
    emaStatus,
    suggestedSl,
    slDistance,
    slPct,
    slGuardrailFlag,
    candleTimeIso: new Date(last5m.timeMs + 19_800_000).toISOString().replace("Z", "+05:30"),
  };
}

/**
 * Two-stage fetch gate: only fetch 1m candles for EMA(5/15/50) confirmation
 * when 5m RSI(14) is in the extreme reversal zone (< 32 or > 68).
 */
export function shouldFetch1mForScreenerCandidate(
  candles5m: readonly ScreenerCandle[],
): boolean {
  if (candles5m.length < 16) return false;
  const rawLast = candles5m[candles5m.length - 1];
  const isTrailingFlatTick =
    candles5m.length >= 17 &&
    rawLast.open === rawLast.close &&
    rawLast.high === rawLast.low &&
    rawLast.open === rawLast.high &&
    candles5m[candles5m.length - 2].high > candles5m[candles5m.length - 2].low;
  const evalCandles = isTrailingFlatTick ? candles5m.slice(0, -1) : candles5m;
  const rsi14 = computeRsi(
    evalCandles.map((c) => c.close),
    14,
  );
  return rsi14 !== null && (rsi14 < 32 || rsi14 > 68);
}

export function isNearTripleOscillatorTrigger(item: ScreenerScanResult): boolean {
  if (item.rsi14 === null || item.stochK === null || item.williamsR14 === null) return false;
  const nearOversold = item.rsi14 < 36 && item.stochK < 26 && item.williamsR14 < -74;
  const nearOverbought = item.rsi14 > 64 && item.stochK > 74 && item.williamsR14 > -26;
  return nearOversold || nearOverbought;
}

export function getScreenerSignalRank(item: ScreenerScanResult): number {
  if (item.emaStatus === "CONFIRMED_BUY" || item.emaStatus === "CONFIRMED_SELL") return 0;
  if (item.reversalDirection === "BULLISH_REVERSAL" || item.reversalDirection === "BEARISH_REVERSAL") {
    return 1;
  }
  if (isNearTripleOscillatorTrigger(item)) return 2;
  if (item.marketStatus === "LIVE" && item.ltp !== null && item.rsi14 !== null) return 3;
  if (item.marketStatus !== "UNAVAILABLE" && item.ltp !== null && item.rsi14 !== null) return 4;
  return 5;
}

export function sortScreenerResultsSignalsFirst(
  results: readonly ScreenerScanResult[],
): ScreenerScanResult[] {
  return [...results].sort((a, b) => {
    const rankDiff = getScreenerSignalRank(a) - getScreenerSignalRank(b);
    if (rankDiff !== 0) return rankDiff;
    return a.symbol.localeCompare(b.symbol);
  });
}

export const SCREENER_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

export function isScreenerAlertEligible(item: ScreenerScanResult): boolean {
  return item.emaStatus === "CONFIRMED_BUY" || item.emaStatus === "CONFIRMED_SELL";
}

export function getScreenerAlertKey(item: ScreenerScanResult): string {
  const dir = item.emaStatus === "CONFIRMED_BUY" ? "BULLISH" : "BEARISH";
  return `${item.symbol}:${dir}`;
}

export function shouldDispatchScreenerAlert(
  cooldownMap: ReadonlyMap<string, number>,
  item: ScreenerScanResult,
  nowMs: number = Date.now(),
  cooldownMs: number = SCREENER_ALERT_COOLDOWN_MS,
): boolean {
  if (!isScreenerAlertEligible(item)) return false;
  const key = getScreenerAlertKey(item);
  const lastSent = cooldownMap.get(key);
  if (lastSent !== undefined && nowMs - lastSent < cooldownMs) {
    return false;
  }
  return true;
}

export function markScreenerAlertDispatched(
  cooldownMap: Map<string, number>,
  item: ScreenerScanResult,
  nowMs: number = Date.now(),
): void {
  cooldownMap.set(getScreenerAlertKey(item), nowMs);
}

export function formatScreenerConfirmedAlert(
  item: ScreenerScanResult,
  timestampIst: string,
): string {
  const dir = item.emaStatus === "CONFIRMED_BUY" ? "BULLISH" : "BEARISH";
  const ltp = item.ltp !== null ? item.ltp.toFixed(2) : "—";
  const rsi = item.rsi14 !== null ? item.rsi14.toFixed(2) : "—";
  const stoch = item.stochK !== null ? item.stochK.toFixed(2) : "—";
  const wr = item.williamsR14 !== null ? item.williamsR14.toFixed(2) : "—";
  const sl = item.suggestedSl !== null ? item.suggestedSl.toFixed(2) : "—";
  const slDist = item.slDistance !== null ? item.slDistance.toFixed(2) : "—";

  return [
    `[SCREENER 1M CONFIRMED] ${item.symbol} (${item.bucket})`,
    `Direction: ${dir} (${item.emaStatus})`,
    `LTP: ${ltp}`,
    `5m RSI: ${rsi} | Stoch: ${stoch} | %R: ${wr}`,
    `Suggested Structural SL: ${sl} (Dist: ${slDist})`,
    `Time: ${timestampIst}`,
  ].join("\n");
}

export function filterScreenerResults(
  results: readonly ScreenerScanResult[],
  bucketFilter: "ALL" | ScreenerAssetBucket,
  directionFilter: ScreenerDirectionFilter,
  searchQuery = "",
): ScreenerScanResult[] {
  const q = searchQuery.trim().toUpperCase();
  const filtered = results.filter((item) => {
    if (bucketFilter !== "ALL" && item.bucket !== bucketFilter) return false;
    if (q && !item.symbol.toUpperCase().includes(q) && !item.displayName.toUpperCase().includes(q)) {
      return false;
    }
    if (directionFilter === "BULLISH_REVERSAL" && item.reversalDirection !== "BULLISH_REVERSAL") {
      return false;
    }
    if (directionFilter === "BEARISH_REVERSAL" && item.reversalDirection !== "BEARISH_REVERSAL") {
      return false;
    }
    if (
      directionFilter === "CONFIRMED_1M_EMA" &&
      item.emaStatus !== "CONFIRMED_BUY" &&
      item.emaStatus !== "CONFIRMED_SELL"
    ) {
      return false;
    }
    return true;
  });
  return sortScreenerResultsSignalsFirst(filtered);
}
