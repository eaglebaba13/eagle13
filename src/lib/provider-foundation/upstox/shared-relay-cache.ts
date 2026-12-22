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

export function buildUpstoxCacheKey(input: UpstoxCacheKeyInput): string {
  const endpoint = input.endpoint.trim().toLowerCase();
  const instrument = input.instrument.trim().toUpperCase();
  const expiry = input.expiry ? input.expiry.trim().toUpperCase() : "NONE";

  const extra = input.params
    ? Object.keys(input.params)
        .sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(input.params?.[k] ?? ""))}`)
        .join("&")
    : "";

  return extra
    ? `upstox:${endpoint}:${instrument}:${expiry}:${extra}`
    : `upstox:${endpoint}:${instrument}:${expiry}`;
}

export class SharedUpstoxRelayCache {
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<CachedRelayResult<unknown>>>();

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
    },
  ): Promise<CachedRelayResult<T>> {
    const key = buildUpstoxCacheKey(keyInput);
    const nowMs = options?.nowMs ?? Date.now();
    const ttlMs = Math.max(0, options?.ttlMs ?? this.defaultTtlMs);

    const existing = this.entries.get(key) as CacheEntry<T> | undefined;
    if (existing && existing.expiresAtMs > nowMs) {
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

    const activePromise = this.inFlight.get(key) as Promise<CachedRelayResult<T>> | undefined;
    if (activePromise) {
      return activePromise;
    }

    const run = (async (): Promise<CachedRelayResult<T>> => {
      try {
        const fetched = await fetcher();
        const finishedAtMs = options?.nowMs ?? Date.now();
        const fetchedAt = new Date(finishedAtMs).toISOString();
        const provider = fetched.provider?.trim() || "UPSTOX";
        const sourceTimestamp = fetched.sourceTimestamp ?? null;
        const expiresAtMs = finishedAtMs + ttlMs;

        if (ttlMs > 0) {
          this.entries.set(key, {
            data: fetched.data,
            provider,
            sourceTimestamp,
            fetchedAt,
            expiresAtMs,
          });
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
      } finally {
        this.inFlight.delete(key);
      }
    })();

    this.inFlight.set(key, run as Promise<CachedRelayResult<unknown>>);
    return run;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  size(): number {
    return this.entries.size;
  }

  inFlightSize(): number {
    return this.inFlight.size;
  }
}
