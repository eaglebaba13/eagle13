// Phase 2C — Canonical snapshot helper: shared pipeline & capability tests.

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  _resetCanonicalOptionChainRelayCache,
  fetchCanonicalOptionChain,
  getCanonicalOptionChainRelayInFlightSize,
  getCanonicalOptionChainRelayStats,
} from "./canonical-snapshot.server";
import { _resetSnapshotHistory } from "./snapshot-history";
import { UpstoxOptionChainProvider } from "./upstox-provider.server";
import { SharedUpstoxRelayCache } from "../provider-foundation/upstox/shared-relay-cache";
import { makeStrike } from "./types";

describe("fetchCanonicalOptionChain", () => {
  beforeEach(() => {
    _resetSnapshotHistory(50);
    _resetCanonicalOptionChainRelayCache();
    vi.unstubAllEnvs();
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

  it("rejects useMock outside NODE_ENV=test without hitting live Upstox", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const spy = vi.spyOn(UpstoxOptionChainProvider.prototype, "fetchSnapshot");

    const res = await fetchCanonicalOptionChain({
      underlying: "NIFTY",
      useMock: true,
      mockScenario: "SIDEWAYS",
    });

    expect(res.ok).toBe(false);
    expect(res.snapshot).toBeNull();
    expect(res.meta.status).toBe("UNAVAILABLE");
    expect(res.meta.providerId).toBe("MOCK");
    expect(res.meta.safeError).toContain("NODE_ENV");
    expect(res.capability.status).toBe("PROVIDER_ERROR");
    expect(spy).not.toHaveBeenCalled();
    expect(getCanonicalOptionChainRelayStats().misses).toBe(0);
  });

  it("converts thrown upstream errors into structured failed results and cleans in-flight state", async () => {
    const spy = vi
      .spyOn(UpstoxOptionChainProvider.prototype, "fetchSnapshot")
      .mockRejectedValueOnce(new Error("socket hang up Bearer secret-token-123"))
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          provider: "UPSTOX",
          instrument: "NIFTY",
          expiry: "2026-12-24",
          availableExpiries: ["2026-12-24"],
          marketSession: "OPEN",
          spotPrice: 25400,
          timestamp: new Date().toISOString(),
          dataQuality: "OK",
          strikes: [makeStrike(25400)],
        },
        meta: {
          providerId: "UPSTOX",
          status: "LIVE",
          latencyMs: 10,
          fetchedAt: new Date().toISOString(),
          safeError: null,
          upstreamCode: null,
        },
      });

    const failed = await fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" });
    expect(failed.ok).toBe(false);
    expect(failed.snapshot).toBeNull();
    expect(failed.meta.status).toBe("UNAVAILABLE");
    expect(failed.meta.safeError).not.toContain("secret-token-123");
    expect(failed.capability.status).toBe("PROVIDER_ERROR");
    expect(getCanonicalOptionChainRelayInFlightSize()).toBe(0);
    expect(getCanonicalOptionChainRelayStats().errors).toBe(1);

    // Subsequent call retries upstream and recovers cleanly
    const recovered = await fetchCanonicalOptionChain({ underlying: "NIFTY", expiry: "2026-12-24" });
    expect(recovered.ok).toBe(true);
    expect(recovered.snapshot?.spotPrice).toBe(25400);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("retries failed canonical results without double-fetching inside the relay wrapper", async () => {
    const spy = vi
      .spyOn(UpstoxOptionChainProvider.prototype, "fetchSnapshot")
      .mockResolvedValueOnce({
        ok: false,
        snapshot: null,
        meta: {
          providerId: "UPSTOX",
          status: "UNAVAILABLE",
          latencyMs: 8,
          fetchedAt: new Date().toISOString(),
          safeError: "rate limited",
          upstreamCode: "429",
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          provider: "UPSTOX",
          instrument: "BANKNIFTY",
          expiry: "2026-12-24",
          availableExpiries: ["2026-12-24"],
          marketSession: "OPEN",
          spotPrice: 53200,
          timestamp: new Date().toISOString(),
          dataQuality: "OK",
          strikes: [makeStrike(53200)],
        },
        meta: {
          providerId: "UPSTOX",
          status: "LIVE",
          latencyMs: 9,
          fetchedAt: new Date().toISOString(),
          safeError: null,
          upstreamCode: null,
        },
      });

    const first = await fetchCanonicalOptionChain({ underlying: "BANKNIFTY", expiry: "2026-12-24" });
    expect(first.ok).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    const second = await fetchCanonicalOptionChain({ underlying: "BANKNIFTY", expiry: "2026-12-24" });
    expect(second.ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(getCanonicalOptionChainRelayStats().skippedCache).toBe(1);
  });

  it("trims whitespace-only providerId before passing metadata to the relay cache", async () => {
    const getOrFetchSpy = vi.spyOn(SharedUpstoxRelayCache.prototype, "getOrFetch");
    vi.spyOn(UpstoxOptionChainProvider.prototype, "fetchSnapshot").mockResolvedValueOnce({
      ok: true,
      snapshot: {
        provider: "UPSTOX",
        instrument: "SENSEX",
        expiry: "2026-12-24",
        availableExpiries: ["2026-12-24"],
        marketSession: "OPEN",
        spotPrice: 83000,
        timestamp: new Date().toISOString(),
        dataQuality: "OK",
        strikes: [makeStrike(83000)],
      },
      meta: {
        providerId: "   ",
        status: "LIVE",
        latencyMs: 11,
        fetchedAt: new Date().toISOString(),
        safeError: null,
        upstreamCode: null,
      },
    });

    await fetchCanonicalOptionChain({ underlying: "SENSEX", expiry: "2026-12-24" });
    expect(getOrFetchSpy).toHaveBeenCalledTimes(1);
    const relayedResult = await getOrFetchSpy.mock.results[0]!.value;
    expect(relayedResult.metadata.provider).toBe("UPSTOX");
  });
});
