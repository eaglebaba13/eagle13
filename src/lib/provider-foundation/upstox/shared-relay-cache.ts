// Non-breaking Upstox shared relay cache foundation (F-04).
// Provides deterministic TTL caching and in-flight promise deduplication for
// option-chain and quote reads without introducing Redis or modifying protected math engines.

export interface UpstoxCacheKeyInput {
  readonly endpoint: string;
  readonly instrument: string;
  readonly expiry?: string | null;
  readonly params?: Readonly<Record<string, string | number | boolean | null | undefined>>;
}

export interface CachedProviderMetadata {
  readonly provider: string;
  readonly sourceTimestamp: string | null;
  readonly fetchedAt: string;
  readonly cacheHit: boolean;
  readonly expiresAtMs: number;
}

export interface CachedRelayResult<T> {
  readonly data: T | null;
  readonly metadata: CachedProviderMetadata;
}

interface CacheEntry<T> {
  readonly data: T | null;
  readonly provider: string;
  readonly sourceTimestamp: string | null;
  readonly fetchedAt: string;
  readonly expiresAtMs: number;
}

function encodeParamValue(
  value: string | number | boolean | null,
): string {
  if (value === null) return "n:";
  if (typeof value === "boolean") return `b:${value ? "1" : "0"}`;
  if (typeof value === "number") return `d:${encodeURIComponent(String(value))}`;
  return `s:${encodeURIComponent(value)}`;
}

export function buildUpstoxCacheKey(input: UpstoxCacheKeyInput): string {
  const endpoint = input.endpoint.trim().toLowerCase();
  const instrument = input.instrument.trim().toUpperCase();
  const expiry = input.expiry ? input.expiry.trim().toUpperCase() : "NONE";

  const extra = input.params
    ? Object.keys(input.params)
        .filter((k) => input.params?.[k] !== undefined)
        .sort()
        .map((k) => {
          const val = input.params?.[k] as string | number | boolean | null;
          return `${encodeURIComponent(k)}=${encodeParamValue(val)}`;
        })
        .join("&")
    : "";

  return extra
    ? `upstox:${endpoint}:${instrument}:${expiry}:${extra}`
    : `upstox:${endpoint}:${instrument}:${expiry}`;
}

export interface RelayCacheStats {
  readonly hits: number;
  readonly misses: number;
  readonly inFlightDedupes: number;
  readonly skippedCache: number;
  readonly errors: number;
}

export class SharedUpstoxRelayCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<CachedRelayResult<unknown>>>();
  private hits = 0;
  private misses = 0;
  private inFlightDedupes = 0;
  private skippedCache = 0;
  private errors = 0;

  constructor(private readonly defaultTtlMs = 5_000) {}

  async getOrFetch<T>(
    keyInput: UpstoxCacheKeyInput,
    fetcher: () => Promise<{
      readonly data: T | null;
      readonly provider?: string;
      readonly sourceTimestamp?: string | null;
    }>,
    options?: {
      readonly ttlMs?: number;
      readonly nowMs?: number;
      readonly shouldCache?: (result: { readonly data: T | null }) => boolean;
    },
  ): Promise<CachedRelayResult<T>> {
    const key = buildUpstoxCacheKey(keyInput);
    const nowMs = options?.nowMs ?? Date.now();
    const ttlMs = Math.max(0, options?.ttlMs ?? this.defaultTtlMs);

    const existing = this.entries.get(key) as CacheEntry<T> | undefined;
    if (existing && existing.expiresAtMs > nowMs) {
      this.hits += 1;
      return {
        data: existing.data,
        metadata: {
          provider: existing.provider,
          sourceTimestamp: existing.sourceTimestamp,
          fetchedAt: existing.fetchedAt,
          cacheHit: true,
          expiresAtMs: existing.expiresAtMs,
        },
      };
    }
    if (existing) {
      this.entries.delete(key);
    }

    const activePromise = this.inFlight.get(key) as Promise<CachedRelayResult<T>> | undefined;
    if (activePromise) {
      this.inFlightDedupes += 1;
      return activePromise;
    }

    this.misses += 1;
    const run = (async (): Promise<CachedRelayResult<T>> => {
      try {
        const fetched = await fetcher();
        const finishedAtMs = options?.nowMs ?? Date.now();
        const fetchedAt = new Date(finishedAtMs).toISOString();
        const provider = fetched.provider?.trim() || "UPSTOX";
        const sourceTimestamp = fetched.sourceTimestamp ?? null;
        const expiresAtMs = finishedAtMs + ttlMs;
        const cacheAllowed = options?.shouldCache ? options.shouldCache(fetched) : true;

        if (ttlMs > 0 && cacheAllowed) {
          this.entries.set(key, {
            data: fetched.data,
            provider,
            sourceTimestamp,
            fetchedAt,
            expiresAtMs,
          });
        } else {
          this.skippedCache += 1;
        }

        return {
          data: fetched.data,
          metadata: {
            provider,
            sourceTimestamp,
            fetchedAt,
            cacheHit: false,
            expiresAtMs,
          },
        };
      } catch (err) {
        this.errors += 1;
        throw err;
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, run as Promise<CachedRelayResult<unknown>>);
    return run;
  }

  getStats(): RelayCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      inFlightDedupes: this.inFlightDedupes,
      skippedCache: this.skippedCache,
      errors: this.errors,
    };
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.inFlightDedupes = 0;
    this.skippedCache = 0;
    this.errors = 0;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.resetStats();
  }

  size(): number {
    return this.entries.size;
  }

  inFlightSize(): number {
    return this.inFlight.size;
  }
}
