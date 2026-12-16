import { createServerFn } from "@tanstack/react-start";
import { cached } from "@/lib/server-cache";
import {
  SCREENER_WATCHLIST,
  evaluateIntradayReversal,
  sortScreenerResultsSignalsFirst,
  type ScreenerCandle,
  type ScreenerInstrumentSpec,
  type ScreenerScanResult,
  type ScreenerSnapshot,
} from "./intradayReversalScreener";

const YAHOO_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/";
const BINANCE_ENDPOINTS = [
  "https://api.binance.com/api/v3/klines",
  "https://data-api.binance.vision/api/v3/klines",
] as const;

const FETCH_CONCURRENCY = 16;

async function fetchWithTimeout(url: string, timeoutMs = 4500): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "EagleBABA-Screener/1.0",
        Accept: "application/json",
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchBinanceCandles(
  symbol: string,
  interval: "5m" | "1m",
  limit = 100,
): Promise<ScreenerCandle[]> {
  for (const base of BINANCE_ENDPOINTS) {
    try {
      const url = `${base}?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`;
      const resp = await fetchWithTimeout(url);
      if (!resp.ok) continue;
      const rows = (await resp.json()) as unknown[];
      if (!Array.isArray(rows)) continue;
      const candles: ScreenerCandle[] = [];
      for (const row of rows) {
        if (!Array.isArray(row) || row.length < 6) continue;
        const timeMs = Number(row[0]);
        const open = Number(row[1]);
        const high = Number(row[2]);
        const low = Number(row[3]);
        const close = Number(row[4]);
        const volume = Number(row[5]);
        if (
          Number.isFinite(timeMs) &&
          Number.isFinite(open) &&
          Number.isFinite(high) &&
          Number.isFinite(low) &&
          Number.isFinite(close)
        ) {
          candles.push({ timeMs, open, high, low, close, volume });
        }
      }
      if (candles.length > 0) return candles;
    } catch {
      // try fallback endpoint
    }
  }
  return [];
}

async function fetchYahooCandles(
  yahooSymbol: string,
  interval: "5m" | "1m",
): Promise<ScreenerCandle[]> {
  try {
    const range = interval === "5m" ? "5d" : "1d";
    const url = `${YAHOO_BASE}${encodeURIComponent(yahooSymbol)}?interval=${interval}&range=${range}`;
    const resp = await fetchWithTimeout(url);
    if (!resp.ok) return [];
    const json = (await resp.json()) as {
      chart?: {
        result?: Array<{
          timestamp?: number[];
          indicators?: {
            quote?: Array<{
              open?: Array<number | null>;
              high?: Array<number | null>;
              low?: Array<number | null>;
              close?: Array<number | null>;
              volume?: Array<number | null>;
            }>;
          };
        }>;
      };
    };
    const res = json?.chart?.result?.[0];
    const ts = res?.timestamp ?? [];
    const q = res?.indicators?.quote?.[0];
    if (!q || ts.length === 0) return [];

    const candles: ScreenerCandle[] = [];
    for (let i = 0; i < ts.length; i++) {
      const o = q.open?.[i];
      const h = q.high?.[i];
      const l = q.low?.[i];
      const c = q.close?.[i];
      if (o == null || h == null || l == null || c == null) continue;
      candles.push({
        timeMs: ts[i] * 1000,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: q.volume?.[i] ?? 0,
      });
    }
    return candles;
  } catch {
    return [];
  }
}

async function scanInstrument(spec: ScreenerInstrumentSpec): Promise<ScreenerScanResult> {
  let candles5m: ScreenerCandle[] = [];
  let candles1m: ScreenerCandle[] = [];

  if (spec.bucket === "BTC" && spec.binanceSymbol) {
    [candles5m, candles1m] = await Promise.all([
      fetchBinanceCandles(spec.binanceSymbol, "5m", 100),
      fetchBinanceCandles(spec.binanceSymbol, "1m", 100),
    ]);
  } else if (spec.yahooSymbol) {
    [candles5m, candles1m] = await Promise.all([
      fetchYahooCandles(spec.yahooSymbol, "5m"),
      fetchYahooCandles(spec.yahooSymbol, "1m"),
    ]);
    if (candles5m.length < 16 && spec.binanceSymbol) {
      [candles5m, candles1m] = await Promise.all([
        fetchBinanceCandles(spec.binanceSymbol, "5m", 100),
        fetchBinanceCandles(spec.binanceSymbol, "1m", 100),
      ]);
    }
  }

  return evaluateIntradayReversal({
    spec,
    candles5m,
    candles1m,
  });
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length);
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      try {
        const value = await fn(items[idx], idx);
        results[idx] = { status: "fulfilled", value };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export const fetchIntradayReversalScreener = createServerFn({ method: "GET" }).handler(
  async (): Promise<ScreenerSnapshot> => {
    return cached(
      "eaglebaba:intraday-reversal-screener:v2",
      async () => {
        const settled = await mapWithConcurrency(
          SCREENER_WATCHLIST,
          FETCH_CONCURRENCY,
          (spec) => scanInstrument(spec),
        );
        const results: ScreenerScanResult[] = settled.map((item, idx) => {
          if (item.status === "fulfilled") return item.value;
          return evaluateIntradayReversal({
            spec: SCREENER_WATCHLIST[idx],
            candles5m: [],
            candles1m: [],
          });
        });

        const istIso = new Date(Date.now() + 19_800_000)
          .toISOString()
          .replace("Z", "+05:30");

        return {
          title: "EagleBABA Multi-Asset Intraday Reversal Screener",
          generatedAtIst: istIso,
          results: sortScreenerResultsSignalsFirst(results),
        };
      },
      { ttlMs: 25_000, swrMs: 60_000 },
    );
  },
);
