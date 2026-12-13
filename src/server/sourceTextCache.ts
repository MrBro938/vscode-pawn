export interface SourceTextCacheStats {
  entries: number;
  bytes: number;
}

/**
 * Byte-bounded LRU for indexed source text.
 *
 * The workspace index should retain file paths and parsed include directives,
 * not a second copy of every source file. Text is loaded from disk on demand
 * and only recently-used files remain in memory.
 */
export class SourceTextCache {
  private readonly entries = new Map<string, { text: string; bytes: number }>();
  private currentBytes = 0;

  constructor(
    readonly maxBytes: number,
    readonly maxEntries: number
  ) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("Source text cache maxBytes must be positive");
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("Source text cache maxEntries must be positive");
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.currentBytes;
  }

  get(uri: string): string | undefined {
    const entry = this.entries.get(uri);
    if (!entry) return undefined;

    this.entries.delete(uri);
    this.entries.set(uri, entry);
    return entry.text;
  }

  set(uri: string, text: string): boolean {
    this.delete(uri);

    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > this.maxBytes) return false;

    this.entries.set(uri, { text, bytes });
    this.currentBytes += bytes;
    this.trim();
    return this.entries.has(uri);
  }

  delete(uri: string): boolean {
    const entry = this.entries.get(uri);
    if (!entry) return false;

    this.entries.delete(uri);
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes);
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.currentBytes = 0;
  }

  private trim(): void {
    while (
      this.entries.size > this.maxEntries ||
      this.currentBytes > this.maxBytes
    ) {
      const oldestUri = this.entries.keys().next().value;
      if (oldestUri === undefined) break;
      this.delete(oldestUri);
    }
  }
}
