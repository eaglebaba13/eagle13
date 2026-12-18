import { createServerFn } from "@tanstack/react-start";
import upstoxEquityKeysRaw from "@/lib/market-data/upstox-equity-keys.json";
import { cached } from "@/lib/server-cache";
import {
  SCREENER_WATCHLIST,
  evaluateIntradayReversal,
  formatScreenerConfirmedAlert,
  getScreenerAlertKey,
  isScreenerPaperSyncEligible,
  markScreenerAlertDispatched,
  reconcileScreenerLatch,
  shouldDispatchScreenerAlert,
  shouldFetch1mForScreenerCandidate,
  sortScreenerResultsSignalsFirst,
  type ScreenerAlertStatus,
  type ScreenerCandle,
  type ScreenerInstrumentSpec,
  type ScreenerLatchedSetup,
  type ScreenerScanResult,
  type ScreenerSnapshot,
} from "./intradayReversalScreener";
import {
  buildGtfPreTradeChecklist,
  type GtfFoBanStatus,
} from "./gtfPreTradeChecklist";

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

const UPSTOX_EQUITY_KEY_OVERRIDES: Readonly<Record<string, string>> = {
  BSOFT: "NSE_EQ|INE836A01035",
  GUJGASLTD: "NSE_EQ|INE844O01030",
  HINDPETRO: "NSE_EQ|INE094A01015",
  ICICIPRULI: "NSE_EQ|INE726G01019",
  LTIM: "NSE_EQ|INE214T01019",
};

type LastKnownGoodEntry = {
  result: ScreenerScanResult;
  cachedAtMs: number;
};

const lastKnownGoodBySymbol = new Map<string, LastKnownGoodEntry>();
const screenerLatchRegistry = new Map<string, ScreenerLatchedSetup>();
const alertCooldownBySymbolDir = new Map<string, number>();
let lastAlertDispatchedAtIst: string | null = null;
let lastAlertLabel: string | null = null;
let totalAlertsDispatched = 0;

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
    return UPSTOX_EQUITY_KEYS[spec.symbol] ?? UPSTOX_EQUITY_KEY_OVERRIDES[spec.symbol] ?? null;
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
  const isCurrentlyLatched = screenerLatchRegistry.has(spec.symbol);
  const lkg = lastKnownGoodBySymbol.get(spec.symbol);
  if (!isCurrentlyLatched && lkg && nowMs - lkg.cachedAtMs <= SYMBOL_LKG_FRESH_MS) {
    return lkg.result;
  }

  // Stage 1: Fetch 5m candles first
  const candles5m = await fetchCandles5m(spec, upstoxToken);

  if (candles5m.length < 16) {
    if (lkg && nowMs - lkg.cachedAtMs <= SYMBOL_LKG_MAX_STALE_MS) {
      return isCurrentlyLatched
        ? reconcileScreenerLatch(screenerLatchRegistry, lkg.result, nowMs)
        : lkg.result;
    }
    return evaluateIntradayReversal({
      spec,
      candles5m: [],
      candles1m: [],
      nowMs,
    });
  }

  // Stage 2: Fetch 1m candles for extreme RSI candidates OR any currently latched symbol
  const candles1m =
    isCurrentlyLatched || shouldFetch1mForScreenerCandidate(candles5m)
      ? await fetchCandles1m(spec, upstoxToken)
      : [];

  const evaluated = evaluateIntradayReversal({
    spec,
    candles5m,
    candles1m,
    nowMs,
  });

  const result = reconcileScreenerLatch(screenerLatchRegistry, evaluated, nowMs);

  if (result.closedEvent) {
    const ev = result.closedEvent;
    const blockedFoSymbols = await getBlockedFoSymbols();
    if (isScreenerPaperSyncEligible(ev.symbol, ev.bucket, blockedFoSymbols)) {
      await syncScreenerTradeToPaperDesk({
        tradeId: ev.tradeId,
        symbol: ev.symbol,
        bucket: ev.bucket,
        direction: ev.direction,
        entryPrice: ev.entryPrice,
        slPrice: ev.sl,
        initialSlPrice: ev.sl,
        tp1Price: ev.tp1,
        tp2Price: ev.tp2,
        status: "CLOSED",
        beMoved: ev.beMoved,
        exitPrice: ev.exitPrice,
        exitReason: ev.exitReason,
        closedAt: new Date(nowMs).toISOString(),
        trailMode: "1M_EMA_5_15",
      });
    }
  }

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

function resolveTelegramChatIds(): string[] {
  const sources = [
    process.env.TELEGRAM_CHAT_ID ?? "",
    process.env.TELEGRAM_BROADCAST_CHAT_ID ?? "",
    process.env.TELEGRAM_CHAT_IDS ?? "",
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    for (const part of src.split(",")) {
      const cid = part.trim();
      if (cid && !seen.has(cid)) {
        seen.add(cid);
        out.push(cid);
      }
    }
  }
  return out;
}

async function getFoBanStatusMap(): Promise<Map<string, GtfFoBanStatus>> {
  const statusMap = new Map<string, GtfFoBanStatus>();
  try {
    const { getFoBanTrackerReport } = await import("@/lib/market-data/fo-ban-tracker.server");
    const report = await getFoBanTrackerReport(false);
    for (const sec of report.inBan) statusMap.set(sec.symbol.toUpperCase(), "IN_BAN");
    for (const sec of report.upcomingBan) statusMap.set(sec.symbol.toUpperCase(), "UPCOMING_BAN");
    for (const sec of report.recentlyUnbanned) statusMap.set(sec.symbol.toUpperCase(), "RECENTLY_UNBANNED");
    for (const [sym, entry] of Object.entries(report.allMap)) {
      const upper = sym.toUpperCase();
      if (statusMap.has(upper)) continue;
      if (entry.status === "IN_BAN" || entry.status === "UPCOMING_BAN" || entry.mwplPercent >= 80) {
        statusMap.set(upper, entry.status === "IN_BAN" ? "IN_BAN" : "UPCOMING_BAN");
      } else if (entry.status === "RECENTLY_UNBANNED") {
        statusMap.set(upper, "RECENTLY_UNBANNED");
      } else {
        statusMap.set(upper, "NORMAL");
      }
    }
  } catch (err) {
    console.warn("[screener-fo-ban] tracker lookup skipped:", err instanceof Error ? err.message : String(err));
  }
  return statusMap;
}

async function getBlockedFoSymbols(): Promise<Set<string>> {
  const blocked = new Set<string>();
  const statusMap = await getFoBanStatusMap();
  for (const [sym, st] of statusMap.entries()) {
    if (st === "IN_BAN" || st === "UPCOMING_BAN") {
      blocked.add(sym);
    }
  }
  return blocked;
}

async function sendTelegramAlert(text: string): Promise<boolean> {
  const enabled = (process.env.TELEGRAM_ENABLED ?? "true").toLowerCase() !== "false";
  const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatIds = resolveTelegramChatIds();
  if (!enabled || !token || chatIds.length === 0) {
    console.warn("[screener-telegram] skipped: missing config or disabled", {
      enabled,
      hasToken: Boolean(token),
      chatCount: chatIds.length,
    });
    return false;
  }

  let anyDelivered = false;
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (const chatId of chatIds) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(url, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: chatId, text }),
        });
        if (res.ok) {
          anyDelivered = true;
        } else {
          console.error(`[screener-telegram] HTTP ${res.status} for chat ${chatId}`);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.error(
        `[screener-telegram] dispatch error for chat ${chatId}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return anyDelivered;
}

async function sendWhatsAppAlert(text: string): Promise<boolean> {
  const enabled = (process.env.WHATSAPP_GROUP_ENABLED ?? "false").toLowerCase();
  if (enabled !== "1" && enabled !== "true" && enabled !== "yes") {
    return false;
  }
  const webhookUrl = (
    process.env.WHATSAPP_GROUP_WEBHOOK_URL ||
    "http://eaglebaba-whatsapp-bridge:3105/send-group"
  ).trim();
  const groupJid = (
    process.env.WHATSAPP_GROUP_JID ||
    "120363334827895116@g.us"
  ).trim();
  if (!webhookUrl || !groupJid) {
    console.warn("[screener-whatsapp] skipped: missing webhook URL or group JID");
    return false;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(webhookUrl, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ groupJid, message: text }),
    });
    if (!res.ok) {
      console.error(`[screener-whatsapp] HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(
      "[screener-whatsapp] dispatch error:",
      err instanceof Error ? err.message : String(err),
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function dispatchScreenerConfirmedAlerts(
  results: readonly ScreenerScanResult[],
  alertsEnabled: boolean,
  istIso: string,
): Promise<ScreenerAlertStatus> {
  if (alertsEnabled) {
    const nowMs = Date.now();
    for (const item of results) {
      if (!shouldDispatchScreenerAlert(alertCooldownBySymbolDir, item, nowMs)) {
        continue;
      }
      const text = formatScreenerConfirmedAlert(item, istIso);
      const [tgOk, waOk] = await Promise.all([
        sendTelegramAlert(text),
        sendWhatsAppAlert(text),
      ]);
      if (tgOk || waOk) {
        markScreenerAlertDispatched(alertCooldownBySymbolDir, item, nowMs);
        lastAlertDispatchedAtIst = istIso;
        lastAlertLabel = getScreenerAlertKey(item);
        totalAlertsDispatched += 1;
      }
    }
  }
  return {
    enabled: alertsEnabled,
    lastDispatchedAtIst: lastAlertDispatchedAtIst,
    lastAlertLabel,
    totalDispatched: totalAlertsDispatched,
  };
}

const lastPaperSyncSignatureByTradeId = new Map<string, string>();

async function syncScreenerTradeToPaperDesk(payload: Record<string, unknown>): Promise<void> {
  const tradeId = String(payload.tradeId ?? "");
  const sig = JSON.stringify([
    payload.status,
    payload.beMoved,
    payload.slPrice,
    payload.exitPrice,
    payload.exitReason,
    payload.livePrice,
  ]);
  if (tradeId && lastPaperSyncSignatureByTradeId.get(tradeId) === sig) {
    return;
  }
  const baseUrl = (process.env.ICT_PAPER_BACKEND_URL || "http://eaglebaba-ict-paper:8000").replace(/\/+$/, "");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const secret = (process.env.INTERNAL_BRIDGE_SECRET ?? "").trim();
  if (secret) {
    headers["X-Internal-Bridge-Key"] = secret;
  }
  try {
    const res = await fetch(`${baseUrl}/api/ict-paper/screener-sync`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok && tradeId) {
      lastPaperSyncSignatureByTradeId.set(tradeId, sig);
      if (lastPaperSyncSignatureByTradeId.size > 400) {
        const firstKey = lastPaperSyncSignatureByTradeId.keys().next().value;
        if (firstKey) lastPaperSyncSignatureByTradeId.delete(firstKey);
      }
    }
  } catch (err) {
    console.warn("[screener-paper-sync] failed:", err instanceof Error ? err.message : String(err));
  }
}

async function syncActiveScreenerTradesToPaperDesk(
  results: readonly ScreenerScanResult[],
): Promise<void> {
  const blockedFoSymbols = await getBlockedFoSymbols();
  for (const row of results) {
    const isConfirmed =
      row.emaStatus === "CONFIRMED_BUY" || row.emaStatus === "CONFIRMED_SELL";
    if (!isConfirmed || !row.tradeId || row.entryPrice == null) continue;
    if (!isScreenerPaperSyncEligible(row.symbol, row.bucket, blockedFoSymbols)) {
      continue;
    }
    await syncScreenerTradeToPaperDesk({
      tradeId: row.tradeId,
      symbol: row.symbol,
      bucket: row.bucket,
      direction: row.reversalDirection,
      entryPrice: row.entryPrice,
      slPrice: row.activeSl ?? row.suggestedSl ?? row.entryPrice,
      initialSlPrice: row.suggestedSl ?? row.entryPrice,
      tp1Price: row.tp1 ?? null,
      tp2Price: row.tp2 ?? row.entryPrice,
      status: "OPEN",
      beMoved: Boolean(row.beTrailActive),
      livePrice: row.ltp ?? row.entryPrice,
      trailMode: "1M_EMA_5_15",
      rationale: `Screener 1m EMA (5/15/50) confirmed [${row.bucket}] · ${row.trailStatus ?? "ACTIVE"}`,
    });
  }
}

export const fetchIntradayReversalScreener = createServerFn({ method: "GET" })
  .validator((input: { alertsEnabled?: boolean } | undefined) => ({
    alertsEnabled: input?.alertsEnabled !== false,
  }))
  .handler(async ({ data }): Promise<ScreenerSnapshot> => {
    const snapshot = await cached(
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

        const foBanStatusMap = await getFoBanStatusMap();
        const enrichedResults = results.map((row) => ({
          ...row,
          gtfChecklist: buildGtfPreTradeChecklist({
            symbol: row.symbol,
            bucket: row.bucket,
            ltp: row.ltp,
            reversalDirection: row.reversalDirection,
            emaStatus: row.emaStatus,
            suggestedSl: row.suggestedSl,
            tp1: row.tp1,
            foBanStatus: foBanStatusMap.get(row.symbol.toUpperCase()) ?? "NORMAL",
          }),
        }));

        return {
          title: "EagleBABA Multi-Asset Intraday Reversal Screener",
          generatedAtIst: istIso,
          results: sortScreenerResultsSignalsFirst(enrichedResults),
        };
      },
      { ttlMs: 30_000, swrMs: 120_000 },
    );

    const alertStatus = await dispatchScreenerConfirmedAlerts(
      snapshot.results,
      data.alertsEnabled,
      snapshot.generatedAtIst,
    );
    await syncActiveScreenerTradesToPaperDesk(snapshot.results);
    return {
      ...snapshot,
      alertStatus,
    };
  });
