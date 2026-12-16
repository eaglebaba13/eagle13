import { createServerFn } from "@tanstack/react-start";
import upstoxEquityKeysRaw from "@/lib/market-data/upstox-equity-keys.json";
import { cached } from "@/lib/server-cache";
import {
  SCREENER_WATCHLIST,
  evaluateIntradayReversal,
  shouldFetch1mForScreenerCandidate,
  sortScreenerResultsSignalsFirst,
  type ScreenerCandle,
  type ScreenerInstrumentSpec,
  type ScreenerScanResult,
  type ScreenerSnapshot,
} from "./intradayReversalScreener";

const UPSTOX_BASE = "https://api.upstox.com/v3/historical-candle";
const YAHOO_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/";
const BINANCE_ENDPOINTS = [
  "https://api.binance.com/api/v3/klines",
  "https://data-api.binance.vision/api/v3/klines",
] as const;

const FETCH_CONCURRENCY = 5;
const BATCH_PACING_MS = 150;
const REQUEST_TIMEOUT_MS = 8000;
const SYMBOL_LKG_FRESH_MS = 90_000;
const SYMBOL_LKG_MAX_STALE_MS = 300_000;

const UPSTOX_INDEX_KEYS: Readonly<Record<string, string>> = {
  NIFTY50: "NSE_INDEX|Nifty 50",
  BANKNIFTY: "NSE_INDEX|Nifty Bank",
  FINNIFTY: "NSE_INDEX|Nifty Fin Service",
  SENSEX: "BSE_INDEX|SENSEX",
};

const UPSTOX_EQUITY_KEYS = upstoxEquityKeysRaw as Readonly<Record<string, string>>;

type LastKnownGoodEntry = {
  result: ScreenerScanResult;
  cachedAtMs: number;
};

const lastKnownGoodBySymbol = new Map<string, LastKnownGoodEntry>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getUpstoxToken(): string {
  return (
    process.env.UPSTOX_ACCESS_TOKEN ||
    process.env.UPSTOX_ANALYTICS_TOKEN ||
    ""
  ).trim();
}

function getUpstoxInstrumentKey(spec: ScreenerInstrumentSpec): string | null {
  if (spec.bucket === "INDEX") {
    return UPSTOX_INDEX_KEYS[spec.symbol] ?? null;
  }
  if (spec.bucket === "F&O") {
    return UPSTOX_EQUITY_KEYS[spec.symbol] ?? null;
  }
  return null;
}

function istDateStr(offsetDays = 0): string {
  const ms = Date.now() + 19_800_000 + offsetDays * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

async function fetchWithTimeout(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "EagleBABA-Screener/1.0",
        Accept: "application/json",
        ...headers,
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

function parseUpstoxCandles(raw: unknown): ScreenerCandle[] {
  if (!Array.isArray(raw)) return [];
  const candles: ScreenerCandle[] = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const timeMs = Date.parse(String(row[0]));
    const open = Number(row[1]);
    const high = Number(row[2]);
    const low = Number(row[3]);
    const close = Number(row[4]);
    const volume = row.length >= 6 ? Number(row[5]) : 0;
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
  candles.sort((a, b) => a.timeMs - b.timeMs);
  return candles;
}

async function fetchUpstoxCandles(
  instrumentKey: string,
  interval: "5" | "1",
  token: string,
): Promise<ScreenerCandle[]> {
  if (!token) return [];
  const headers = { Authorization: `Bearer ${token}` };
  const encKey = encodeURIComponent(instrumentKey);

  try {
    const intradayUrl = `${UPSTOX_BASE}/intraday/${encKey}/minutes/${interval}`;
    const resp = await fetchWithTimeout(intradayUrl, headers);
    let candles: ScreenerCandle[] = [];
    if (resp.ok) {
      const json = (await resp.json()) as { data?: { candles?: unknown[] } };
      candles = parseUpstoxCandles(json?.data?.candles);
    }

    // Early session or closed hours: supplement with recent 3-day historical candles
    if (candles.length < (interval === "5" ? 18 : 50)) {
      const toDate = istDateStr(0);
      const fromDate = istDateStr(-4);
      const histUrl = `${UPSTOX_BASE}/${encKey}/minutes/${interval}/${toDate}/${fromDate}`;
      const histResp = await fetchWithTimeout(histUrl, headers);
      if (histResp.ok) {
        const histJson = (await histResp.json()) as { data?: { candles?: unknown[] } };
        const histCandles = parseUpstoxCandles(histJson?.data?.candles);
        if (histCandles.length > candles.length) {
          const merged = new Map<number, ScreenerCandle>();
          for (const c of histCandles) merged.set(c.timeMs, c);
          for (const c of candles) merged.set(c.timeMs, c);
          candles = Array.from(merged.values()).sort((a, b) => a.timeMs - b.timeMs);
        }
      }
    }
    return candles;
  } catch {
    return [];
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

async function fetchCandles5m(
  spec: ScreenerInstrumentSpec,
  upstoxToken: string,
): Promise<ScreenerCandle[]> {
  if (spec.bucket === "BTC" && spec.binanceSymbol) {
    return fetchBinanceCandles(spec.binanceSymbol, "5m", 100);
  }

  const upstoxKey = getUpstoxInstrumentKey(spec);
  if (upstoxKey && upstoxToken) {
    const upstox5m = await fetchUpstoxCandles(upstoxKey, "5", upstoxToken);
    if (upstox5m.length >= 16) return upstox5m;
  }

  if (spec.yahooSymbol) {
    const yahoo5m = await fetchYahooCandles(spec.yahooSymbol, "5m");
    if (yahoo5m.length >= 16) return yahoo5m;
  }

  if (spec.binanceSymbol) {
    return fetchBinanceCandles(spec.binanceSymbol, "5m", 100);
  }

  return [];
}

async function fetchCandles1m(
  spec: ScreenerInstrumentSpec,
  upstoxToken: string,
): Promise<ScreenerCandle[]> {
  if (spec.bucket === "BTC" && spec.binanceSymbol) {
    return fetchBinanceCandles(spec.binanceSymbol, "1m", 100);
  }

  const upstoxKey = getUpstoxInstrumentKey(spec);
  if (upstoxKey && upstoxToken) {
    const upstox1m = await fetchUpstoxCandles(upstoxKey, "1", upstoxToken);
    if (upstox1m.length >= 50) return upstox1m;
  }

  if (spec.yahooSymbol) {
    const yahoo1m = await fetchYahooCandles(spec.yahooSymbol, "1m");
    if (yahoo1m.length >= 50) return yahoo1m;
  }

  if (spec.binanceSymbol) {
    return fetchBinanceCandles(spec.binanceSymbol, "1m", 100);
  }

  return [];
}

async function scanInstrument(
  spec: ScreenerInstrumentSpec,
  upstoxToken: string,
): Promise<ScreenerScanResult> {
  const nowMs = Date.now();
  const lkg = lastKnownGoodBySymbol.get(spec.symbol);
  if (lkg && nowMs - lkg.cachedAtMs <= SYMBOL_LKG_FRESH_MS) {
    return lkg.result;
  }

  // Stage 1: Fetch 5m candles first
  const candles5m = await fetchCandles5m(spec, upstoxToken);

  if (candles5m.length < 16) {
    if (lkg && nowMs - lkg.cachedAtMs <= SYMBOL_LKG_MAX_STALE_MS) {
      return lkg.result;
    }
    return evaluateIntradayReversal({
      spec,
      candles5m: [],
      candles1m: [],
      nowMs,
    });
  }

  // Stage 2: Only fetch 1m candles when 5m RSI is in extreme zone (< 32 or > 68)
  const candles1m = shouldFetch1mForScreenerCandidate(candles5m)
    ? await fetchCandles1m(spec, upstoxToken)
    : [];

  const result = evaluateIntradayReversal({
    spec,
    candles5m,
    candles1m,
    nowMs,
  });

  if (result.ltp !== null && result.rsi14 !== null) {
    lastKnownGoodBySymbol.set(spec.symbol, { result, cachedAtMs: nowMs });
  }

  return result;
}

async function mapWithThrottledConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  pacingMs: number,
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
      if (pacingMs > 0 && nextIdx < items.length) {
        await delay(pacingMs);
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
      "eaglebaba:intraday-reversal-screener:v3",
      async () => {
        const upstoxToken = getUpstoxToken();
        const settled = await mapWithThrottledConcurrency(
          SCREENER_WATCHLIST,
          FETCH_CONCURRENCY,
          BATCH_PACING_MS,
          (spec) => scanInstrument(spec, upstoxToken),
        );
        const results: ScreenerScanResult[] = settled.map((item, idx) => {
          if (item.status === "fulfilled") return item.value;
          const fallbackSpec = SCREENER_WATCHLIST[idx];
          const lkg = lastKnownGoodBySymbol.get(fallbackSpec.symbol);
          if (lkg && Date.now() - lkg.cachedAtMs <= SYMBOL_LKG_MAX_STALE_MS) {
            return lkg.result;
          }
          return evaluateIntradayReversal({
            spec: fallbackSpec,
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
      { ttlMs: 30_000, swrMs: 120_000 },
    );
  },
);
