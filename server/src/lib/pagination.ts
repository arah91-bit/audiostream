export interface PaginationParams {
  offset: number;
  limit: number;
}

export interface PaginatedSlice<T> {
  items: T[];
  total: number;
  hasMore: boolean;
  nextOffset: number;
}

export const DEFAULT_PAGE_LIMIT = 24;
export const MAX_PAGE_LIMIT = 100;

/**
 * Parses `offset` and `limit` query parameters with safe bounds.
 */
export function parsePaginationParams(
  query: { offset?: string; limit?: string } | undefined,
  defaultLimit = DEFAULT_PAGE_LIMIT
): PaginationParams {
  const rawOffset = Number.parseInt(query?.offset ?? '', 10);
  const rawLimit = Number.parseInt(query?.limit ?? '', 10);

  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(MAX_PAGE_LIMIT, rawLimit)
      : defaultLimit;

  return { offset, limit };
}

/**
 * Slices an ordered result array into a paginated response envelope.
 */
export function paginateItems<T>(
  allItems: T[],
  { offset, limit }: PaginationParams
): PaginatedSlice<T> {
  const items = allItems.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  return {
    items,
    total: allItems.length,
    hasMore: nextOffset < allItems.length,
    nextOffset,
  };
}

/**
 * Bounded in-memory TTL cache for stabilizing paginated catalog slices across
 * rapid scroll requests without leaking state across app instances.
 */
export class TtlCache<T> {
  private readonly pending = new Map<string, Promise<T>>();
  private readonly store = new Map<string, { value: T; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number | ((value: T) => number) = 60_000,
    private readonly maxEntries = 50
  ) {}

  async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
    const cached = this.store.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    this.store.delete(key);

    const existing = this.pending.get(key);
    if (existing) return existing;

    const pending = loader();
    this.pending.set(key, pending);
    try {
      const value = await pending;
      const ttlMs = typeof this.ttlMs === 'number' ? this.ttlMs : this.ttlMs(value);
      if (ttlMs <= 0) return value;
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) {
          this.store.delete(oldestKey);
        }
      }
      this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
      return value;
    } finally {
      this.pending.delete(key);
    }
  }
}
