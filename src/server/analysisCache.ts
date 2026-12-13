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
    const stringBytes = (value: unknown): number =>
      typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;

    const tokenWeight = analysis.tokens.reduce<number>((weight, value) => {
      const token = value as { value?: string };
      return weight + 64 + stringBytes(token.value);
    }, 0);
    const symbolWeight = analysis.symbols.reduce<number>((weight, value) => {
      const symbol = value as {
        name?: string;
        detail?: string;
        documentation?: string;
        macroPattern?: string;
        macroReplacement?: string;
        value?: string;
        tag?: string;
        inferredTag?: string;
        macroParameters?: readonly string[];
        parameters?: readonly {
          name?: string;
          tag?: string;
          detail?: string;
        }[];
      };
      const parameterWeight = (symbol.parameters || []).reduce(
        (total, parameter) => total + 64 +
          stringBytes(parameter.name) +
          stringBytes(parameter.tag) +
          stringBytes(parameter.detail),
        0
      );
      const macroParameterWeight = (symbol.macroParameters || []).reduce(
        (total, parameter) => total + 16 + stringBytes(parameter),
        0
      );
      return weight + 192 +
        stringBytes(symbol.name) +
        stringBytes(symbol.detail) +
        stringBytes(symbol.documentation) +
        stringBytes(symbol.macroPattern) +
        stringBytes(symbol.macroReplacement) +
        stringBytes(symbol.value) +
        stringBytes(symbol.tag) +
        stringBytes(symbol.inferredTag) +
        parameterWeight +
        macroParameterWeight;
    }, 0);

    // Approximate retained heap bytes, rather than counting a token as one
    // unit. This is intentionally conservative and is not an exact V8 heap size.
    return Math.max(
      1,
      Buffer.byteLength(analysis.text, "utf8") + tokenWeight + symbolWeight
    );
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
