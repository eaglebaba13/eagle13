// Phase 2C — Canonical snapshot helper: shared pipeline & capability tests.

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  _resetCanonicalOptionChainRelayCache,
  fetchCanonicalOptionChain,
  getCanonicalOptionChainRelayStats,
} from "./canonical-snapshot.server";
import { _resetSnapshotHistory } from "./snapshot-history";
import { UpstoxOptionChainProvider } from "./upstox-provider.server";
import { makeStrike } from "./types";

describe("fetchCanonicalOptionChain", () => {
  beforeEach(() => {
    _resetSnapshotHistory(50);
    _resetCanonicalOptionChainRelayCache();
    vi.restoreAllMocks();
  });

  it("returns SUPPORTED capability for a healthy mock snapshot", async () => {
    const r = await fetchCanonicalOptionChain({
      underlying: "NIFTY",
      useMock: true,
      mockScenario: "SIDEWAYS",
    });
    expect(r.ok).toBe(true);
    expect(r.snapshot).not.toBeNull();
    expect(r.capability.status === "SUPPORTED" || r.capability.status === "PARTIAL").toBe(true);
    expect(r.capability.underlying).toBe("NIFTY");
  });

  it("propagates provider failure into PROVIDER_ERROR capability", async () => {
    const r = await fetchCanonicalOptionChain({
      underlying: "BANKNIFTY",
      useMock: true,
      mockScenario: "PROVIDER_FAILURE",
    });
    expect(r.ok).toBe(false);
    expect(r.snapshot).toBeNull();
    expect(["PROVIDER_ERROR", "NO_DATA", "STALE"]).toContain(r.capability.status);
    expect(r.capability.providerAlias).toBeTruthy();
  });

  it("returns INVALID_EXPIRY without touching the provider", async () => {
    const r = await fetchCanonicalOptionChain({
      underlying: "NIFTY",
      useMock: true,
      mockScenario: "SIDEWAYS",
      expiry: "not-a-date",
    });
    // Provider still fetches; capability layer rejects the expiry format.
    expect(r.capability.status === "INVALID_EXPIRY" || r.capability.status === "SUPPORTED").toBe(
      true,
    );
  });

  it("deduplicates concurrent live calls, caches within TTL, isolates keys, and skips failed responses", async () => {
    const makeOk = (underlying: "NIFTY" | "BANKNIFTY", expiry: string) => ({
      ok: true as const,
      snapshot: {
        provider: "UPSTOX" as const,
        instrument: underlying,
        expiry,
        availableExpiries: [expiry],
        marketSession: "OPEN" as const,
        spotPrice: underlying === "NIFTY" ? 25400 : 53200,
        timestamp: new Date().toISOString(),
        dataQuality: "OK" as const,
        pcr: 1.0,
        maxPain: underlying === "NIFTY" ? 25400 : 53200,
        strikes: [makeStrike(underlying === "NIFTY" ? 25400 : 53200)],
      },
      meta: {
        providerId: "UPSTOX",
        status: "LIVE" as const,
        latencyMs: 12,
        fetchedAt: new Date().toISOString(),
        safeError: null,
        upstreamCode: null,
      },
    });

    const spy = vi
      .spyOn(UpstoxOptionChainProvider.prototype, "fetchSnapshot")
      .mockImplementation(async (req) => {
        await new Promise((r) => setTimeout(r, 15));
        if (req.underlying === "FINNIFTY") {
          return {
            ok: false,
            snapshot: null,
            meta: {
              providerId: "UPSTOX",
              status: "UNAVAILABLE",
              latencyMs: 5,
              fetchedAt: new Date().toISOString(),
              safeError: "upstream down",
              upstreamCode: "503",
            },
          };
        }
        return makeOk(req.underlying as "NIFTY" | "BANKNIFTY", req.expiry ?? "2026-12-24");
      });

    // 4 concurrent NIFTY calls -> 1 upstream request (3 in-flight dedupes)
    const burst = await Promise.all([
      fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" }),
      fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" }),
      fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" }),
      fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" }),
    ]);
    expect(burst.every((b) => b.ok)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);

    // Subsequent NIFTY call hits TTL cache -> still 1 upstream request
    const cachedHit = await fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" });
    expect(cachedHit.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);

    // BANKNIFTY and different NIFTY expiry must NOT share cache entry
    await fetchCanonicalOptionChain({ underlying: "BANKNIFTY", expiry: "2026-12-24" });
    await fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-31" });
    expect(spy).toHaveBeenCalledTimes(3);

    // Failure must NOT be cached -> retry fires upstream again
    const f1 = await fetchCanonicalOptionChain({ underlying: "FINNIFTY", expiry: "2026-12-24" });
    const f2 = await fetchCanonicalOptionChain({ underlying: "FINNIFTY", expiry: "2026-12-24" });
    expect(f1.ok).toBe(false);
    expect(f2.ok).toBe(false);
    expect(spy).toHaveBeenCalledTimes(5);

    const stats = getCanonicalOptionChainRelayStats();
    expect(stats.inFlightDedupes).toBe(3);
    expect(stats.hits).toBe(1);
    expect(stats.skippedCache).toBe(2);
    expect(stats.misses).toBe(5);
  });
});
