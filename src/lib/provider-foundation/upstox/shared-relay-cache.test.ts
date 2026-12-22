import { describe, expect, it, vi } from "vitest";
import { SharedUpstoxRelayCache, buildUpstoxCacheKey } from "./shared-relay-cache";

describe("SharedUpstoxRelayCache", () => {
  it("isolates cache keys across instruments, expiries, and params", () => {
    const k1 = buildUpstoxCacheKey({ endpoint: "option-chain", instrument: "NIFTY", expiry: "2026-12-24" });
    const k2 = buildUpstoxCacheKey({ endpoint: "option-chain", instrument: "BANKNIFTY", expiry: "2026-12-24" });
    const k3 = buildUpstoxCacheKey({ endpoint: "option-chain", instrument: "NIFTY", expiry: "2026-12-31" });
    const k4 = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
      params: { interval: "5m", strikeStep: 50 },
    });
    expect(new Set([k1, k2, k3, k4]).size).toBe(4);
  });

  it("distinguishes null, undefined, and empty string while preserving key order stability", () => {
    const kOmitted = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
    });
    const kUndefined = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
      params: { filter: undefined },
    });
    const kNull = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
      params: { filter: null },
    });
    const kEmpty = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
      params: { filter: "" },
    });
    const kLiteralNull = buildUpstoxCacheKey({
      endpoint: "option-chain",
      instrument: "NIFTY",
      expiry: "2026-12-24",
      params: { filter: "null" },
    });

    // undefined is semantically equivalent to omitted
    expect(kUndefined).toBe(kOmitted);
    // null, empty string, omitted, and literal "null" are all distinct
    expect(new Set([kOmitted, kNull, kEmpty, kLiteralNull]).size).toBe(4);

    // Parameter key order does not affect generated key
    const kOrderA = buildUpstoxCacheKey({
      endpoint: "quote",
      instrument: "NIFTY",
      params: { interval: "5m", strikeStep: 50, active: true },
    });
    const kOrderB = buildUpstoxCacheKey({
      endpoint: "quote",
      instrument: "NIFTY",
      params: { active: true, strikeStep: 50, interval: "5m" },
    });
    expect(kOrderA).toBe(kOrderB);

    // Typed encoding prevents string vs primitive collisions
    const kBool = buildUpstoxCacheKey({
      endpoint: "quote",
      instrument: "NIFTY",
      params: { active: true },
    });
    const kBoolStr = buildUpstoxCacheKey({
      endpoint: "quote",
      instrument: "NIFTY",
      params: { active: "true" },
    });
    expect(kBool).not.toBe(kBoolStr);
  });

  it("caches within TTL, expires after TTL, and preserves freshness metadata", async () => {
    const cache = new SharedUpstoxRelayCache(5_000);
    const fetcher = vi.fn().mockResolvedValue({
      data: { spot: 25465.2 },
      provider: "UPSTOX",
      sourceTimestamp: "2026-12-22T09:20:00+05:30",
    });

    const r1 = await cache.getOrFetch(
      { endpoint: "quote", instrument: "NIFTY" },
      fetcher,
      { nowMs: 1_000, ttlMs: 5_000 },
    );
    expect(r1.metadata.cacheHit).toBe(false);
    expect(r1.metadata.sourceTimestamp).toBe("2026-12-22T09:20:00+05:30");
    expect(r1.data).toEqual({ spot: 25465.2 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    const r2 = await cache.getOrFetch(
      { endpoint: "quote", instrument: "NIFTY" },
      fetcher,
      { nowMs: 4_000, ttlMs: 5_000 },
    );
    expect(r2.metadata.cacheHit).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const r3 = await cache.getOrFetch(
      { endpoint: "quote", instrument: "NIFTY" },
      fetcher,
      { nowMs: 7_000, ttlMs: 5_000 },
    );
    expect(r3.metadata.cacheHit).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent in-flight requests and cleans up on rejection", async () => {
    const cache = new SharedUpstoxRelayCache(5_000);
    let resolveFn!: (v: { data: number }) => void;
    const inflightFetcher = vi.fn(
      () => new Promise<{ data: number }>((resolve) => { resolveFn = resolve; }),
    );

    const p1 = cache.getOrFetch({ endpoint: "quote", instrument: "NIFTY" }, inflightFetcher);
    const p2 = cache.getOrFetch({ endpoint: "quote", instrument: "NIFTY" }, inflightFetcher);
    expect(cache.inFlightSize()).toBe(1);
    expect(inflightFetcher).toHaveBeenCalledTimes(1);

    resolveFn({ data: 25500 });
    const [a, b] = await Promise.all([p1, p2]);
    expect(a.data).toBe(25500);
    expect(b.data).toBe(25500);
    expect(cache.inFlightSize()).toBe(0);

    // Rejected promise must clean up inFlight and NOT poison cache
    const failing = vi.fn().mockRejectedValueOnce(new Error("upstream 503"));
    await expect(
      cache.getOrFetch({ endpoint: "quote", instrument: "BANKNIFTY" }, failing),
    ).rejects.toThrow("upstream 503");
    expect(cache.inFlightSize()).toBe(0);
    expect(cache.size()).toBe(1); // Only NIFTY cached
  });

  it("supports explicit null data responses without fabricating fallbacks", async () => {
    const cache = new SharedUpstoxRelayCache(5_000);
    const nullFetcher = vi.fn().mockResolvedValue({ data: null, provider: "UPSTOX" });
    const res = await cache.getOrFetch({ endpoint: "option-chain", instrument: "FINNIFTY" }, nullFetcher);
    expect(res.data).toBeNull();
    expect(res.metadata.provider).toBe("UPSTOX");
  });

  it("respects shouldCache=false for failed payloads and records accurate relay stats", async () => {
    const cache = new SharedUpstoxRelayCache(10_000);
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce({ data: { ok: false }, provider: "UPSTOX" })
      .mockResolvedValueOnce({ data: { ok: true }, provider: "UPSTOX" });

    // First call: failure -> skippedCache=1, NOT cached
    const r1 = await cache.getOrFetch<{ readonly ok: boolean }>(
      { endpoint: "v2/option/chain", instrument: "NIFTY" },
      fetcher,
      { nowMs: 1_000, shouldCache: (e) => Boolean(e.data?.ok) },
    );
    expect(r1.data?.ok).toBe(false);
    expect(cache.size()).toBe(0);

    // Retry succeeds and IS cached
    const r2 = await cache.getOrFetch<{ readonly ok: boolean }>(
      { endpoint: "v2/option/chain", instrument: "NIFTY" },
      fetcher,
      { nowMs: 1_500, shouldCache: (e) => Boolean(e.data?.ok) },
    );
    expect(r2.data?.ok).toBe(true);
    expect(cache.size()).toBe(1);

    // Subsequent call within TTL hits cache
    const r3 = await cache.getOrFetch<{ readonly ok: boolean }>(
      { endpoint: "v2/option/chain", instrument: "NIFTY" },
      fetcher,
      { nowMs: 2_000, shouldCache: (e) => Boolean(e.data?.ok) },
    );
    expect(r3.metadata.cacheHit).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);

    expect(cache.getStats()).toEqual({
      hits: 1,
      misses: 2,
      inFlightDedupes: 0,
      skippedCache: 1,
      errors: 0,
    });
  });
});
