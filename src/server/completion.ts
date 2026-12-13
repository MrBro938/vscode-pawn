import {
  CompletionItem,
  CompletionItemKind,
  InsertTextFormat,
} from "vscode-languageserver";
import { PawnSymbol, PawnSymbolKind } from "./analysis";
import { formatPawnCompletionDetail } from "./symbolDisplay";

export interface PawnCompletionSource {
  uri: string;
  symbols: readonly PawnSymbol[];
  /** Prefix buckets contain numeric offsets into symbols, not retained symbol references. */
  symbolsByPrefix?: ReadonlyMap<string, Uint32Array>;
  /** Approximate retained weight used by the bounded per-file cache. */
  estimatedWeight: number;
}

export const createPawnCompletionSource = (
  uri: string,
  symbols: readonly PawnSymbol[]
): PawnCompletionSource => {
  // Completion does not need token arrays, declaration parameters or the
  // original analysis object. Copy only fields used to build completion items.
  const compactSymbols: PawnSymbol[] = [];
  let estimatedWeight = 0;

  symbols.forEach((symbol) => {
    const compact: PawnSymbol = {
      name: symbol.name,
      kind: symbol.kind,
      start: symbol.start,
      end: symbol.end,
      scopeStart: symbol.scopeStart,
      scopeEnd: symbol.scopeEnd,
      isArray: symbol.isArray,
      tag: symbol.tag,
      inferredTag: symbol.inferredTag,
      detail: symbol.detail?.slice(0, 512),
      macroParameters: symbol.macroParameters?.slice(0, 9),
      macroPattern: symbol.macroPattern?.slice(0, 256),
      macroReplacement: symbol.macroReplacement?.slice(0, 512),
      documentation: symbol.documentation?.slice(0, 1024),
    };
    compactSymbols.push(compact);
    estimatedWeight += 256 +
      compact.name.length * 2 +
      (compact.detail?.length || 0) * 2 +
      (compact.macroPattern?.length || 0) * 2 +
      (compact.macroReplacement?.length || 0) * 2 +
      (compact.documentation?.length || 0) * 2 +
      (compact.macroParameters?.length || 0) * 16;
  });

  const prefixLists = new Map<string, number[]>();
  const add = (prefix: string, index: number) => {
    const matches = prefixLists.get(prefix);
    if (matches) matches.push(index);
    else prefixLists.set(prefix, [index]);
  };

  compactSymbols.forEach((symbol, index) => {
    const name = symbol.name.toLowerCase();
    if (!name) return;
    add(name.slice(0, 1), index);
    if (name.length >= 2) add(name.slice(0, 2), index);
  });

  const symbolsByPrefix = new Map<string, Uint32Array>();
  prefixLists.forEach((indices, prefix) => {
    symbolsByPrefix.set(prefix, Uint32Array.from(indices));
    estimatedWeight += 64 + prefix.length * 2 + indices.length * 4;
  });

  return {
    uri,
    symbols: compactSymbols,
    symbolsByPrefix,
    estimatedWeight,
  };
};

const forEachPrefixCandidate = (
  source: PawnCompletionSource,
  prefix: string,
  visit: (symbol: PawnSymbol) => void
): void => {
  if (!prefix || !source.symbolsByPrefix) {
    source.symbols.forEach(visit);
    return;
  }

  const indices = source.symbolsByPrefix.get(
    prefix.slice(0, Math.min(2, prefix.length))
  );
  if (!indices) return;

  for (const index of indices) {
    const symbol = source.symbols[index];
    if (symbol) visit(symbol);
  }
};

const localKinds = new Set<PawnSymbolKind>(["local", "parameter"]);

const completionKind = (kind: PawnSymbolKind): CompletionItemKind => {
  switch (kind) {
    case "function": return CompletionItemKind.Function;
    case "macro": return CompletionItemKind.Constant;
    case "enum": return CompletionItemKind.Enum;
    case "enumMember": return CompletionItemKind.EnumMember;
    case "type": return CompletionItemKind.TypeParameter;
    default: return CompletionItemKind.Variable;
  }
};

const formatMacroPattern = (symbol: PawnSymbol): string =>
  (symbol.macroPattern || "").replace(/,/g, ", ");

const buildMacroSnippet = (symbol: PawnSymbol): string => {
  const positions = new Map<string, number>();
  let nextPosition = 1;
  const pattern = (symbol.macroPattern || "").replace(/%[0-9]/g, (placeholder) => {
    let position = positions.get(placeholder);
    if (position === undefined) {
      position = nextPosition++;
      positions.set(placeholder, position);
    }
    return "$" + position;
  });
  return symbol.name + pattern + (symbol.macroParameters?.length ? "$0" : "");
};

export const getPawnMacroSignature = (
  symbol: PawnSymbol
): {
  label: string;
  parameters: Array<{ label: string }>;
  documentation?: string;
} | undefined => {
  if (symbol.kind !== "macro" || !symbol.macroParameters?.length) return undefined;

  return {
    label: symbol.name + formatMacroPattern(symbol),
    parameters: symbol.macroParameters.map((label) => ({ label })),
    documentation: symbol.documentation,
  };
};

const toCompletionItem = (symbol: PawnSymbol): CompletionItem => {
  const macroSignature = getPawnMacroSignature(symbol);
  const isParameterizedMacro = !!macroSignature;
  return {
    label: macroSignature?.label || symbol.name,
    kind: isParameterizedMacro
      ? CompletionItemKind.Function
      : completionKind(symbol.kind),
    detail: symbol.kind === "macro"
      ? symbol.macroReplacement || symbol.detail
      : formatPawnCompletionDetail(symbol),
    documentation: symbol.documentation,
    filterText: symbol.name,
    insertText: isParameterizedMacro ? buildMacroSnippet(symbol) : symbol.name,
    insertTextFormat: isParameterizedMacro ? InsertTextFormat.Snippet : undefined,
  };
};

const pawnKeywords = [
  "and", "assert", "bool", "break", "case", "char", "const", "continue",
  "decl", "default", "defined", "do", "else", "enum", "exit", "false",
  "for", "forward", "goto", "if", "native", "new", "not", "operator",
  "or", "public", "return", "sizeof", "sleep", "state", "static", "stock",
  "switch", "tagof", "true", "Float", "while"
];

/**
 * Build completion candidates from the active file and its resolved include
 * closure. Local declarations are offered only after their declaration and
 * while their lexical scope is active. Included files contribute globals only.
 */
export const buildPawnCompletionItemsFromSourceProvider = (
  currentUri: string,
  offset: number,
  sourceUris: Iterable<string>,
  getSource: (uri: string) => PawnCompletionSource | undefined,
  prefix = ""
): CompletionItem[] => {
  const current = getSource(currentUri);
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  const normalizedPrefix = prefix.toLowerCase();

  const add = (symbol: PawnSymbol) => {
    const key = symbol.name.toLowerCase();
    if (normalizedPrefix && !key.startsWith(normalizedPrefix)) return;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(toCompletionItem(symbol));
  };

  if (current) {
    const visibleLocals: PawnSymbol[] = [];
    forEachPrefixCandidate(current, normalizedPrefix, (symbol) => {
      if (
        localKinds.has(symbol.kind) &&
        symbol.start <= offset &&
        offset >= symbol.scopeStart &&
        offset <= symbol.scopeEnd
      ) {
        visibleLocals.push(symbol);
      }
    });

    visibleLocals.sort((left, right) =>
      (left.scopeEnd - left.scopeStart) - (right.scopeEnd - right.scopeStart) ||
      right.start - left.start
    );
    visibleLocals.forEach(add);
  }

  const addGlobals = (source: PawnCompletionSource | undefined) => {
    if (!source) return;
    forEachPrefixCandidate(source, normalizedPrefix, (symbol) => {
      if (localKinds.has(symbol.kind)) return;
      add(symbol);
    });
  };

  // Keep the active file first, then preserve the configured search order.
  addGlobals(current);
  for (const sourceUri of sourceUris) {
    if (sourceUri === currentUri) continue;
    addGlobals(getSource(sourceUri));
  }

  pawnKeywords.forEach((keyword) => {
    const key = keyword.toLowerCase();
    if (normalizedPrefix && !key.startsWith(normalizedPrefix)) return;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({
      label: keyword,
      kind: CompletionItemKind.Keyword,
      filterText: keyword,
      insertText: keyword,
    });
  });

  return items;
};

export const buildPawnCompletionItems = (
  currentUri: string,
  offset: number,
  sources: readonly PawnCompletionSource[],
  prefix = ""
): CompletionItem[] => {
  const byUri = new Map(sources.map((source) => [source.uri, source]));
  return buildPawnCompletionItemsFromSourceProvider(
    currentUri,
    offset,
    sources.map((source) => source.uri),
    (uri) => byUri.get(uri),
    prefix
  );
};
