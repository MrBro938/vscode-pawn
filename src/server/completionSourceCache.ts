export interface CompletionSourcesCacheResult<T> {
  value: T;
  cacheHit: boolean;
}

/**
 * Refresh only entries that are ready. Pending entries remain stale so a
 * later request can pick up their completed background analysis.
 */
export function refreshReadyCompletionSources(
  staleUris: Set<string>,
  isReady: (uri: string) => boolean,
  refresh: (uri: string) => void
): number {
  const deferred = new Set<string>();
  staleUris.forEach((uri) => {
    if (!isReady(uri)) {
      deferred.add(uri);
      return;
    }
    refresh(uri);
  });

  staleUris.clear();
  deferred.forEach((uri) => staleUris.add(uri));
  return deferred.size;
}

/**
 * Small LRU cache for prepared completion sources.
 *
 * Call clear() whenever source contents, the include graph, indexed files or
 * the configured search scope changes.
 */
export class CompletionSourcesCache<T> {
  private readonly entries = new Map<string, T>();

  constructor(private readonly capacity = 8) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("Completion sources cache capacity must be a positive integer");
    }
  }

  getOrCreate(key: string, create: () => T): CompletionSourcesCacheResult<T> {
    if (this.entries.has(key)) {
      const value = this.entries.get(key)!;
      this.entries.delete(key);
      this.entries.set(key, value);
      return { value, cacheHit: true };
    }

    const value = create();
    this.entries.set(key, value);
    while (this.entries.size > this.capacity) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    return { value, cacheHit: false };
  }

  get size(): number {
    return this.entries.size;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  forEachValue(callback: (value: T) => void): void {
    this.entries.forEach(callback);
  }

  clear(): void {
    this.entries.clear();
  }
}


interface VersionedEntry<T> {
  version: number;
  value: T;
  weight: number;
}

/**
 * Byte/weight-bounded LRU for compact per-file completion symbols.
 * Unlike a workspace snapshot, each entry owns data for only one source file,
 * so large include closures cannot pin every parsed AST in memory.
 */
export class PawnCompletionSourceCache<T> {
  private readonly entries = new Map<string, VersionedEntry<T>>();
  private currentWeight = 0;

  constructor(
    readonly maxEntries: number,
    readonly maxWeight: number
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("Completion source cache maxEntries must be positive");
    }
    if (!Number.isInteger(maxWeight) || maxWeight < 1) {
      throw new RangeError("Completion source cache maxWeight must be positive");
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get weight(): number {
    return this.currentWeight;
  }

  get(uri: string, version: number): T | undefined {
    const entry = this.entries.get(uri);
    if (!entry) return undefined;

    if (entry.version !== version) {
      this.delete(uri);
      return undefined;
    }

    this.entries.delete(uri);
    this.entries.set(uri, entry);
    return entry.value;
  }

  set(uri: string, version: number, value: T, weight: number): boolean {
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError("Completion source weight must be a non-negative number");
    }

    this.delete(uri);
    if (weight > this.maxWeight) return false;

    this.entries.set(uri, { version, value, weight });
    this.currentWeight += weight;
    this.trim();
    return this.entries.has(uri);
  }

  delete(uri: string): boolean {
    const entry = this.entries.get(uri);
    if (!entry) return false;

    this.entries.delete(uri);
    this.currentWeight = Math.max(0, this.currentWeight - entry.weight);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.currentWeight = 0;
  }

  private trim(): void {
    while (
      this.entries.size > this.maxEntries ||
      this.currentWeight > this.maxWeight
    ) {
      const oldestUri = this.entries.keys().next().value;
      if (oldestUri === undefined) break;
      this.delete(oldestUri);
    }
  }
}
