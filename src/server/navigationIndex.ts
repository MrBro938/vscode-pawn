import { TextDocument } from "vscode-languageserver-textdocument";
import {
  createPawnFunctionIndex,
  PawnFunction,
} from "./function";
import {
  createPawnDefinitionIndex,
  PawnDefinition,
} from "./definition";

export interface PawnNavigationSourceIndex {
  functions: ReadonlyMap<string, PawnFunction>;
  definitions: ReadonlyMap<string, PawnDefinition>;
  estimatedWeight: number;
}

/**
 * Build a compact per-file index for Go to Definition / Hover.
 * It keeps only function signatures, capped documentation and #define locations;
 * token streams and source strings remain in their separate bounded caches.
 */
export const createPawnNavigationSourceIndex = (
  textDocument: TextDocument
): PawnNavigationSourceIndex => {
  const exactCaseFunctions = createPawnFunctionIndex(textDocument);
  const functions = new Map<string, PawnFunction>();
  exactCaseFunctions.forEach((value, name) => {
    const normalized = name.toLowerCase();
    if (!functions.has(normalized)) functions.set(normalized, value);
  });

  const definitions = createPawnDefinitionIndex(textDocument);
  const bytes = (value: unknown): number =>
    typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0;

  let estimatedWeight = 128;
  functions.forEach((fn, name) => {
    const documentation = fn.completion.documentation;
    estimatedWeight += 256 +
      bytes(name) +
      bytes(fn.completion.label) +
      bytes(fn.completion.insertText) +
      bytes(documentation);
    fn.params?.forEach((parameter) => {
      estimatedWeight += 48 + bytes(parameter.label);
    });
  });
  definitions.forEach((definition, name) => {
    estimatedWeight += 192 +
      bytes(name) +
      bytes(definition.completion.label) +
      bytes(definition.completion.insertText);
  });

  return { functions, definitions, estimatedWeight };
};

/** Byte/weight-bounded LRU cache for per-file navigation indexes. */
export class PawnNavigationSourceCache {
  private readonly entries = new Map<string, {
    version: number;
    value: PawnNavigationSourceIndex;
    weight: number;
  }>();
  private currentWeight = 0;

  constructor(
    readonly maxEntries: number,
    readonly maxWeight: number
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("Navigation cache maxEntries must be positive");
    }
    if (!Number.isInteger(maxWeight) || maxWeight < 1) {
      throw new RangeError("Navigation cache maxWeight must be positive");
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get weight(): number {
    return this.currentWeight;
  }

  get(uri: string, version: number): PawnNavigationSourceIndex | undefined {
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

  set(
    uri: string,
    version: number,
    value: PawnNavigationSourceIndex
  ): boolean {
    this.delete(uri);
    if (value.estimatedWeight > this.maxWeight) return false;

    this.entries.set(uri, {
      version,
      value,
      weight: value.estimatedWeight,
    });
    this.currentWeight += value.estimatedWeight;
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
