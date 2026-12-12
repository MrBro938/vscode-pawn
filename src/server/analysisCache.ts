export interface PawnAnalysisCacheValue {
  text: string;
  tokens: readonly unknown[];
  symbols: readonly unknown[];
}
interface Entry<T extends PawnAnalysisCacheValue> {
  version: number;
  analysis: T;
  weight: number;
}
/**
 * LRU cache for parsed Pawn analyses.
 * Weight is a stable cost estimate (tokens + symbols + source-text units),
 * not a byte-accurate heap measurement. Open editor documents can be pinned.
 */
export class PawnAnalysisCache<T extends PawnAnalysisCacheValue> {
  private readonly entries = new Map<string, Entry<T>>();
  private currentWeight = 0;
  constructor(
    readonly maxWeight: number,
    readonly maxEntries: number,
    private readonly onEvict?: (uri: string) => void
  ) {
    if (!Number.isInteger(maxWeight) || maxWeight < 1) throw new RangeError("Analysis cache maxWeight must be positive");
    if (!Number.isInteger(maxEntries) || maxEntries < 1) throw new RangeError("Analysis cache maxEntries must be positive");
  }
  get size(): number { return this.entries.size; }
  get weight(): number { return this.currentWeight; }
  get(uri: string, version: number): T | undefined {
    const entry = this.entries.get(uri);
    if (!entry) return undefined;
    if (entry.version !== version) {
      this.remove(uri);
      return undefined;
    }
    this.entries.delete(uri);
    this.entries.set(uri, entry);
    return entry.analysis;
  }
  set(uri: string, version: number, analysis: T, pinnedUris: ReadonlySet<string> = new Set<string>()): boolean {
    const weight = this.estimateWeight(analysis);
    const previous = this.entries.get(uri);
    if (previous) {
      this.entries.delete(uri);
      this.currentWeight -= previous.weight;
    }
    if (weight > this.maxWeight && !pinnedUris.has(uri)) {
      if (previous) this.onEvict?.(uri);
      this.trim(pinnedUris);
      return false;
    }
    this.entries.set(uri, { version, analysis, weight });
    this.currentWeight += weight;
    this.trim(pinnedUris);
    return this.entries.has(uri);
  }
  delete(uri: string): boolean { return this.remove(uri); }
  clear(): void {
    const keys = Array.from(this.entries.keys());
    this.entries.clear();
    this.currentWeight = 0;
    keys.forEach((uri) => this.onEvict?.(uri));
  }
  private estimateWeight(analysis: T): number {
    return Math.max(1, analysis.tokens.length + analysis.symbols.length * 4 + Math.ceil(analysis.text.length / 256));
  }
  private remove(uri: string): boolean {
    const entry = this.entries.get(uri);
    if (!entry) return false;
    this.entries.delete(uri);
    this.currentWeight = Math.max(0, this.currentWeight - entry.weight);
    this.onEvict?.(uri);
    return true;
  }
  private trim(pinnedUris: ReadonlySet<string>): void {
    while (this.entries.size > this.maxEntries || this.currentWeight > this.maxWeight) {
      let oldestEvictable: string | undefined;
      for (const uri of this.entries.keys()) {
        if (!pinnedUris.has(uri)) { oldestEvictable = uri; break; }
      }
      if (oldestEvictable === undefined) break;
      this.remove(oldestEvictable);
    }
  }
}
