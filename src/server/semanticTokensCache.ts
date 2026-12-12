export type SemanticTokensDependencyInvalidationReason =
  | "graphChanged"
  | "sourceVersionChanged";

export interface SemanticTokensDependencySnapshot {
  graphGeneration: number;
  sourceVersions: ReadonlyMap<string, number>;
}

export function getSemanticTokensDependencyInvalidationReason(
  snapshot: SemanticTokensDependencySnapshot,
  currentGraphGeneration: number,
  getSourceVersion: (uri: string) => number
): SemanticTokensDependencyInvalidationReason | undefined {
  if (snapshot.graphGeneration !== currentGraphGeneration) return "graphChanged";
  for (const [uri, version] of snapshot.sourceVersions) {
    if (getSourceVersion(uri) !== version) return "sourceVersionChanged";
  }
  return undefined;
}

export function isSemanticTokensDependencySnapshotCurrent(
  snapshot: SemanticTokensDependencySnapshot,
  currentGraphGeneration: number,
  getSourceVersion: (uri: string) => number
): boolean {
  return getSemanticTokensDependencyInvalidationReason(
    snapshot,
    currentGraphGeneration,
    getSourceVersion
  ) === undefined;
}

/**
 * Captures versions for included sources that currently have an analysis.
 * Only primitive version data is retained; AST token/symbol arrays are not.
 */
export function createSemanticTokensProjectDependencySnapshot<TAnalysis>(
  documentUri: string,
  graphGeneration: number,
  includedUris: Iterable<string>,
  getSourceVersion: (uri: string) => number,
  getSourceAnalysis: (uri: string) => TAnalysis | undefined
): SemanticTokensDependencySnapshot {
  const sourceVersions = new Map<string, number>();
  for (const uri of includedUris) {
    if (uri === documentUri) continue;
    if (getSourceAnalysis(uri) === undefined) continue;
    sourceVersions.set(uri, getSourceVersion(uri));
  }
  return { graphGeneration, sourceVersions };
}

const OVERRIDING_SEMANTIC_SYMBOL_KINDS = new Set([
  "function", "macro", "enum", "enumMember", "type"
]);

export function resolveSemanticTokenSymbolKind<T extends string>(
  projectKind: T | undefined,
  documentKind: T | undefined
): T | undefined {
  if (projectKind && OVERRIDING_SEMANTIC_SYMBOL_KINDS.has(projectKind)) return projectKind;
  return documentKind ?? projectKind;
}
