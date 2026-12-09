interface CacheEntry<T> {
  value: T;
  fetchedAt: string;
  expiresAt: number;
}

interface InFlightEntry<T> {
  promise: Promise<{ value: T; fetchedAt: string }>;
}

export interface CacheLoadResult<T> {
  value: T;
  fetchedAt: string;
  cached: boolean;
}

/**
 * Bounded in-memory TTL cache with LRU eviction and in-flight request deduplication.
 * Failed loads are never cached so transient upstream errors can recover immediately.
 */
export class TtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inFlight = new Map<string, InFlightEntry<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number = 200
  ) {}

  get(key: string): CacheEntry<T> | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    // Refresh insertion order for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, value: T, fetchedAt: string = new Date().toISOString()): CacheEntry<T> {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    const entry: CacheEntry<T> = {
      value,
      fetchedAt,
      expiresAt: Date.now() + this.ttlMs
    };
    this.entries.set(key, entry);
    return entry;
  }

  async getOrLoad(
    key: string,
    loader: () => Promise<T>,
    options?: { bypassCache?: boolean }
  ): Promise<CacheLoadResult<T>> {
    const bypassCache = Boolean(options?.bypassCache);
    if (!bypassCache) {
      const existing = this.get(key);
      if (existing) {
        return { value: existing.value, fetchedAt: existing.fetchedAt, cached: true };
      }
      const pending = this.inFlight.get(key);
      if (pending) {
        const result = await pending.promise;
        return { value: result.value, fetchedAt: result.fetchedAt, cached: false };
      }
    }

    const promise = (async () => {
      const value = await loader();
      const fetchedAt = new Date().toISOString();
      this.set(key, value, fetchedAt);
      return { value, fetchedAt };
    })();

    if (!bypassCache) {
      this.inFlight.set(key, { promise });
    }

    try {
      const result = await promise;
      return { value: result.value, fetchedAt: result.fetchedAt, cached: false };
    } finally {
      if (!bypassCache && this.inFlight.get(key)?.promise === promise) {
        this.inFlight.delete(key);
      }
    }
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }
}
