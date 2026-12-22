// Phase 2C — Canonical option-chain snapshot helper (SERVER-ONLY).
//
// Single source of truth for fetching an option-chain snapshot on the
// server. `getOptionChain` and `getCombinedPcr` BOTH call this helper —
// Combined PCR must NEVER perform an independent provider fetch. The
// helper also produces the canonical `OptionChainCapability` alongside
// the snapshot so downstream consumers can gate work on capability
// without re-fetching or duplicating logic.

import type { OptionChainSnapshot, OptionUnderlying } from "./types";
import type { OptionChainProviderMeta } from "./provider";
import type { QualityReport } from "./data-quality";
import type { OptionChainCapability } from "./capability";
import { evaluateOptionChainCapability } from "./capability";
import {
  SharedUpstoxRelayCache,
  type RelayCacheStats,
} from "../provider-foundation/upstox/shared-relay-cache";

/**
 * Endpoint-specific TTL for Upstox `v2/option/chain` snapshots (10s).
 * Consolidates concurrent bursts across OI collector (20s), liquidity collector (120s),
 * Decision Center, GTI Summary, Combined PCR, LTP Calculator, and Options Chain UI
 * without masking intraday market moves or caching failed/mock responses.
 */
export const OPTION_CHAIN_RELAY_TTL_MS = 10_000;

const canonicalOptionChainRelayCache = new SharedUpstoxRelayCache(OPTION_CHAIN_RELAY_TTL_MS);

export function getCanonicalOptionChainRelayStats(): RelayCacheStats {
  return canonicalOptionChainRelayCache.getStats();
}

export function _resetCanonicalOptionChainRelayCache(): void {
  canonicalOptionChainRelayCache.clear();
}

export interface CanonicalSnapshotInput {
  readonly underlying: OptionUnderlying;
  readonly expiry?: string;
  readonly useMock?: boolean;
  readonly mockScenario?: unknown;
}

export interface CanonicalSnapshotResult {
  readonly ok: boolean;
  readonly snapshot: OptionChainSnapshot | null;
  readonly quality: QualityReport | null;
  readonly atm: number | null;
  readonly meta: OptionChainProviderMeta;
  readonly capability: OptionChainCapability;
}

async function fetchCanonicalOptionChainUncached(
  input: CanonicalSnapshotInput,
): Promise<CanonicalSnapshotResult> {
  const { UpstoxOptionChainProvider } = await import("./upstox-provider.server");
  const { assessDataQuality } = await import("./data-quality");
  const { computeAtm } = await import("./atm-engine");
  const { getSnapshotHistory } = await import("./snapshot-history");

  let provider: import("./provider").OptionChainProvider;

  if (process.env.NODE_ENV === "test" && input.useMock) {
    const { MockOptionChainProvider } = await import("./mock-provider");
    provider = new MockOptionChainProvider({ scenario: (input.mockScenario as never) ?? "SIDEWAYS" });
  } else {
    provider = new UpstoxOptionChainProvider();
  }

  const res = await provider.fetchSnapshot({ underlying: input.underlying, expiry: input.expiry });
  const now = new Date().toISOString();

  if (!res.ok || !res.snapshot) {
    const capability = evaluateOptionChainCapability({
      underlying: input.underlying,
      requestedExpiry: input.expiry ?? null,
      ok: false,
      snapshot: null,
      quality: null,
      meta: res.meta,
      nowIso: now,
    });
    return { ok: false, snapshot: null, quality: null, atm: null, meta: res.meta, capability };
  }

  const quality = assessDataQuality(res.snapshot);
  const atm = computeAtm(res.snapshot.strikes, res.snapshot.spotPrice, "ATM").atm;
  try {
    getSnapshotHistory().push(res.snapshot);
  } catch {
    /* best-effort */
  }

  const capability = evaluateOptionChainCapability({
    underlying: input.underlying,
    requestedExpiry: input.expiry ?? null,
    ok: true,
    snapshot: res.snapshot,
    quality,
    meta: res.meta,
    nowIso: now,
  });

  return { ok: true, snapshot: res.snapshot, quality, atm, meta: res.meta, capability };
}

export async function fetchCanonicalOptionChain(
  input: CanonicalSnapshotInput,
): Promise<CanonicalSnapshotResult> {
  // Never route explicit test mocks through the live Upstox relay cache.
  if (process.env.NODE_ENV === "test" && input.useMock) {
    return fetchCanonicalOptionChainUncached(input);
  }

  const relayed = await canonicalOptionChainRelayCache.getOrFetch<CanonicalSnapshotResult>(
    {
      endpoint: "v2/option/chain",
      instrument: input.underlying,
      expiry: input.expiry ?? null,
    },
    async () => {
      const result = await fetchCanonicalOptionChainUncached(input);
      return {
        data: result,
        provider: result.meta.providerId || "UPSTOX",
        sourceTimestamp: result.snapshot?.timestamp ?? result.meta.fetchedAt ?? null,
      };
    },
    {
      ttlMs: OPTION_CHAIN_RELAY_TTL_MS,
      shouldCache: (entry) =>
        Boolean(
          entry.data &&
            entry.data.ok &&
            entry.data.snapshot &&
            entry.data.snapshot.dataQuality !== "FAILED",
        ),
    },
  );

  if (!relayed.data) {
    return fetchCanonicalOptionChainUncached(input);
  }
  return relayed.data;
}
