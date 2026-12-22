// Phase 26 · Stage 5 — Upstox OptionChainProvider adapter.
//
// Server-only. Reads option-chain via Upstox `v2/option/chain`. Never
// exposes tokens. Failures return a safe result with redacted error.
// Does NOT compute Combined PCR; snapshot only.

import {
  UpstoxHttpClient,
  redactUpstoxMessage,
} from "../provider-foundation/upstox/upstox-http.server";
import {
  SharedUpstoxRelayCache,
  type RelayCacheStats,
} from "../provider-foundation/upstox/shared-relay-cache";

/**
 * Endpoint-specific TTL for Upstox `v2/option/contract` expiry lists (5 min).
 * Expiry calendars are stable intraday; caching avoids redundant contract lookups
 * on every option-chain snapshot request.
 */
export const OPTION_CONTRACT_EXPIRY_TTL_MS = 300_000;

const optionContractExpiryRelayCache = new SharedUpstoxRelayCache(OPTION_CONTRACT_EXPIRY_TTL_MS);

export function getOptionContractExpiryRelayStats(): RelayCacheStats {
  return optionContractExpiryRelayCache.getStats();
}

export function _resetOptionContractExpiryRelayCache(): void {
  optionContractExpiryRelayCache.clear();
}
import type {
  OptionChainProvider,
  OptionChainRequest,
  OptionChainResult,
  OptionChainProviderStatus,
} from "./provider";
import { makeStrike, type OptionChainSnapshot, type OptionUnderlying } from "./types";
import upstoxEquityKeys from "../market-data/upstox-equity-keys.json";

const INDEX_INSTRUMENT_KEYS: Record<string, string> = {
  NIFTY: "NSE_INDEX|Nifty 50",
  NIFTY50: "NSE_INDEX|Nifty 50",
  "NIFTY 50": "NSE_INDEX|Nifty 50",
  BANKNIFTY: "NSE_INDEX|Nifty Bank",
  "NIFTY BANK": "NSE_INDEX|Nifty Bank",
  FINNIFTY: "NSE_INDEX|Nifty Fin Service",
  MIDCPNIFTY: "NSE_INDEX|Nifty Midcap Select",
  SENSEX: "BSE_INDEX|SENSEX",
  BANKEX: "BSE_INDEX|BANKEX",
};

export function resolveOptionChainInstrumentKey(underlying: string): string | null {
  const sym = (underlying || "").toUpperCase().trim();
  if (sym.includes("|")) return sym;
  if (INDEX_INSTRUMENT_KEYS[sym]) return INDEX_INSTRUMENT_KEYS[sym];
  const mapped = (upstoxEquityKeys as Record<string, string>)[sym];
  if (mapped) return mapped;
  return null;
}

type UpstoxRow = {
  strike_price?: number;
  expiry?: string;
  underlying_spot_price?: number;
  pcr?: number;
  call_options?: UpstoxLeg;
  put_options?: UpstoxLeg;
};
type UpstoxLeg = {
  market_data?: {
    oi?: number;
    prev_oi?: number;
    volume?: number;
    ltp?: number;
    bid_price?: number;
    ask_price?: number;
  };
  option_greeks?: {
    delta?: number;
    gamma?: number;
    theta?: number;
    vega?: number;
    rho?: number;
    iv?: number;
  };
};

function nOrNull(x: unknown): number | null {
  return typeof x === "number" && Number.isFinite(x) ? x : null;
}

function legFromUpstox(leg: UpstoxLeg | undefined) {
  const md = leg?.market_data ?? {};
  const g = leg?.option_greeks ?? {};
  const oi = nOrNull(md.oi);
  const prevOi = nOrNull(md.prev_oi);
  return {
    oi,
    changeOi: oi != null && prevOi != null ? oi - prevOi : null,
    volume: nOrNull(md.volume),
    iv: nOrNull(g.iv),
    ltp: nOrNull(md.ltp),
    bid: nOrNull(md.bid_price),
    ask: nOrNull(md.ask_price),
    greeks: {
      delta: nOrNull(g.delta),
      gamma: nOrNull(g.gamma),
      theta: nOrNull(g.theta),
      vega: nOrNull(g.vega),
      rho: nOrNull(g.rho),
    },
  };
}

export class UpstoxOptionChainProvider implements OptionChainProvider {
  public readonly id = "UPSTOX";
  private readonly http: UpstoxHttpClient;
  private readonly useSharedExpiryCache: boolean;

  constructor(http?: UpstoxHttpClient) {
    this.http = http ?? new UpstoxHttpClient();
    this.useSharedExpiryCache = http === undefined;
  }

  async listExpiries(underlying: OptionUnderlying): Promise<readonly string[]> {
    const instrumentKey = resolveOptionChainInstrumentKey(underlying);
    if (!instrumentKey) return [];

    const fetchExpiries = async (): Promise<readonly string[]> => {
      const res = await this.http.request<{
        data?: { expiries?: string[] } | Array<{ expiry?: string }>;
      }>({
        path: "v2/option/contract",
        query: { instrument_key: instrumentKey },
      });
      if (!res.ok) return [];
      return extractExpiries(res.data?.data);
    };

    // Bypass shared cache when a caller/test explicitly injects a custom HTTP client.
    if (!this.useSharedExpiryCache) {
      return fetchExpiries();
    }

    const relayed = await optionContractExpiryRelayCache.getOrFetch<readonly string[]>(
      {
        endpoint: "v2/option/contract",
        instrument: instrumentKey,
      },
      async () => ({
        data: await fetchExpiries(),
        provider: this.id,
        sourceTimestamp: new Date().toISOString(),
      }),
      {
        ttlMs: OPTION_CONTRACT_EXPIRY_TTL_MS,
        shouldCache: (entry) => Boolean(entry.data && entry.data.length > 0),
      },
    );

    return relayed.data ?? [];
  }

  async fetchSnapshot(req: OptionChainRequest): Promise<OptionChainResult> {
    const t0 = Date.now();
    const instrumentKey = resolveOptionChainInstrumentKey(req.underlying);
    if (!instrumentKey) {
      return {
        ok: false,
        snapshot: null,
        meta: {
          providerId: this.id,
          status: "UNAVAILABLE",
          latencyMs: Date.now() - t0,
          fetchedAt: new Date().toISOString(),
          safeError: redactUpstoxMessage(`Unknown instrument key for underlying: ${req.underlying}`),
          upstreamCode: null,
        },
      };
    }

    // Upstox `v2/option/chain` REQUIRES both `instrument_key` and
    // `expiry_date`. Omitting `expiry_date` returns HTTP 400 with
    // Upstox error UDAPI1110 / UDAPI100013 depending on account. Resolve
    // the nearest future expiry via `v2/option/contract` when the caller
    // did not pin one explicitly.
    let resolvedExpiry = req.expiry ?? null;
    let expiryResolutionError: string | null = null;
    let fetchedExpiries: readonly string[] = [];
    if (!resolvedExpiry) {
      try {
        const expiries = await this.listExpiries(req.underlying);
        fetchedExpiries = expiries;
        resolvedExpiry = pickNearestExpiry(expiries);
        if (!resolvedExpiry) {
          expiryResolutionError = "no upcoming expiries returned by provider";
        }
      } catch (e) {
        expiryResolutionError = `expiry resolution failed: ${(e as Error).message}`;
      }
    } else {
      try {
        fetchedExpiries = await this.listExpiries(req.underlying);
      } catch {
        fetchedExpiries = [resolvedExpiry];
      }
    }
    if (!resolvedExpiry) {
      return {
        ok: false,
        snapshot: null,
        meta: {
          providerId: this.id,
          status: "UNAVAILABLE",
          latencyMs: Date.now() - t0,
          fetchedAt: new Date().toISOString(),
          safeError: redactUpstoxMessage(expiryResolutionError ?? "expiry unresolved"),
          upstreamCode: null,
        },
      };
    }
    const query: Record<string, string | number | undefined> = {
      instrument_key: instrumentKey,
      expiry_date: resolvedExpiry,
    };
    const res = await this.http.request<{ data?: UpstoxRow[] }>({
      path: "v2/option/chain",
      query,
      requestId: req.requestId,
    });
    const fetchedAt = new Date().toISOString();
    if (!res.ok) {
      const status: OptionChainProviderStatus =
        res.error.httpStatus === 401 || res.error.httpStatus === 403
          ? "AUTH_REQUIRED"
          : "UNAVAILABLE";
      const code = res.error.upstoxErrorCode;
      const baseMsg = res.error.message ?? "";
      const redactedBase = redactUpstoxMessage(baseMsg);
      const composed = code ? `${redactedBase} [${code}]` : redactedBase;
      return {
        ok: false,
        snapshot: null,
        meta: {
          providerId: this.id,
          status,
          latencyMs: Date.now() - t0,
          fetchedAt,
          safeError: composed,
          upstreamCode: code ?? null,
        },
      };
    }
    const rows = Array.isArray(res.data?.data) ? res.data!.data! : [];
    if (rows.length === 0) {
      return {
        ok: false,
        snapshot: null,
        meta: {
          providerId: this.id,
          status: "UNAVAILABLE",
          latencyMs: res.latencyMs,
          fetchedAt,
          safeError: "empty option chain",
          upstreamCode: null,
        },
      };
    }
    const first = rows[0];
    const expiry = resolvedExpiry ?? first.expiry ?? "";
    const spot = nOrNull(first.underlying_spot_price);
    const seen = new Map<number, ReturnType<typeof makeStrike>>();
    for (const r of rows) {
      const strike = nOrNull(r.strike_price);
      if (strike == null) continue;
      seen.set(
        strike,
        makeStrike(strike, legFromUpstox(r.call_options), legFromUpstox(r.put_options)),
      );
    }
    const strikes = [...seen.values()].sort((a, b) => a.strike - b.strike);
    const snap: OptionChainSnapshot = {
      instrument: req.underlying,
      spotPrice: spot,
      timestamp: fetchedAt,
      provider: this.id,
      expiry,
      availableExpiries: fetchedExpiries.length > 0 ? [...fetchedExpiries] : (expiry ? [expiry] : []),
      marketSession: "UNKNOWN",
      dataQuality: strikes.length >= 5 ? "OK" : "PARTIAL",
      strikes,
    };
    return {
      ok: true,
      snapshot: snap,
      meta: {
        providerId: this.id,
        status: "LIVE",
        latencyMs: res.latencyMs,
        fetchedAt,
        safeError: null,
        upstreamCode: null,
      },
    };
  }
}

/**
 * Pick the nearest expiry that is today or later. Falls back to the first
 * item in the list when no future expiry is present.
 */
function pickNearestExpiry(expiries: readonly string[]): string | null {
  if (!expiries.length) return null;
  const today = new Date().toISOString().slice(0, 10);
  const future = [...expiries]
    .filter((e) => typeof e === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e))
    .sort();
  const upcoming = future.find((e) => e >= today);
  return upcoming ?? future[0] ?? null;
}

/**
 * Parse expiries from the Upstox `/v2/option/contract` response.
 *
 * Observed shapes:
 *   1. `{ data: [ { expiry: "YYYY-MM-DD", ... }, ... ] }` (current live API)
 *   2. `{ data: { expiries: ["YYYY-MM-DD", ...] } }` (legacy/mock shape)
 *
 * Returns a de-duplicated, sorted list of ISO date strings.
 */
export function extractExpiries(data: unknown): string[] {
  const collected = new Set<string>();
  if (Array.isArray(data)) {
    for (const row of data) {
      const e = (row as { expiry?: unknown } | null)?.expiry;
      if (typeof e === "string" && /^\d{4}-\d{2}-\d{2}/.test(e)) {
        collected.add(e.slice(0, 10));
      }
    }
  } else if (data && typeof data === "object") {
    const legacy = (data as { expiries?: unknown }).expiries;
    if (Array.isArray(legacy)) {
      for (const e of legacy) {
        if (typeof e === "string" && /^\d{4}-\d{2}-\d{2}/.test(e)) {
          collected.add(e.slice(0, 10));
        }
      }
    }
  }
  return [...collected].sort();
}
