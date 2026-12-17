import {
  createConnection,
  TextDocuments,
  ProposedFeatures,
  CompletionItem,
  TextDocumentPositionParams,
  TextDocumentSyncKind,
  Hover,
  DefinitionParams,
  SignatureHelpParams,
  SignatureHelp,
  CompletionList,
  CompletionParams,
  MarkedString,
  Position,
  Location,
  DocumentSymbol,
  SymbolKind,
  ReferenceParams,
  RenameParams,
  WorkspaceEdit,
  TextEdit,
  SemanticTokensBuilder,
  SemanticTokensLegend,
} from "vscode-languageserver/node";
import { TextDocument } from "vscode-languageserver-textdocument";
import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

import { positionToIndex, findIdentifierAtCursor } from "./util";
import {
  findFunctionIdentifier,
  PawnFunction,
} from "./function";
import {
  buildPawnCompletionItemsFromSourceProvider,
  createPawnCompletionSource,
  getPawnMacroSignature,
  PawnCompletionSource,
} from "./completion";
import { PawnCompletionSourceCache } from "./completionSourceCache";
import {
  formatPawnFunctionSignature,
  formatPawnSymbolHover,
  getPawnSignatureParameters,
} from "./symbolDisplay";
import { PawnDefinition } from "./definition";
import {
  createPawnNavigationSourceIndex,
  PawnNavigationSourceCache,
} from "./navigationIndex";
import { isPawnFunctionInvocation, tokenizePawn } from "./symbols";
import {
  analyzePawn,
  getBoundOccurrences,
  PawnAnalysis,
  PawnAnalysisProfiler,
  PawnSymbol,
  findPawnTokenAtOffset,
  resolvePawnSymbol,
} from "./analysis";
import {
  buildPawnIncludeGraph,
  PawnIncludeGraph,
  PawnIncludeDirective,
  resolveIncludeUris,
  getIncludedFileUris,
  extractPawnIncludes,
  updatePawnIncludeGraph,
  normalizePawnPath,
  PawnIncludeMode,
  PawnFunctionSearchScope,
  getPawnSearchUris,
} from "./includeGraph";
import { resolveIncludeConfiguration } from "./includeConfig";
import { PerformanceMonitor } from "../performance";
import { PawnAnalysisCache } from "./analysisCache";
import { SourceTextCache } from "./sourceTextCache";
import {
  appendCrashLog,
  createRuntimeSnapshot,
  writeRuntimeSnapshot,
} from "../crashDiagnostics";
import {
  extractPawnColorDefineExpressions,
  PawnColorDefine,
  PawnColorDefineExpression,
  resolvePawnColorDefines,
} from "./colorDefines";
import {
  createSemanticTokensProjectDependencySnapshot,
  getSemanticTokensDependencyInvalidationReason,
  resolveSemanticTokenSymbolKind,
  SemanticTokensDependencySnapshot,
} from "./semanticTokensCache";

const crashLogArgumentIndex = process.argv.indexOf("--pawn-crash-log");
const crashLogPath = crashLogArgumentIndex >= 0
  ? process.argv[crashLogArgumentIndex + 1]
  : undefined;
const serverRuntimeSnapshotPath = crashLogPath
  ? path.join(path.dirname(crashLogPath), "pawn-server-state.json")
  : undefined;
let uncaughtExceptionLogged = false;
let serverExitRequested = false;
let lastServerActivity = "module initialization";
let lastServerActivityAt = new Date().toISOString();
let serverRuntimeHeartbeat: NodeJS.Timeout | undefined;

const markServerActivity = (activity: string) => {
  lastServerActivity = activity;
  lastServerActivityAt = new Date().toISOString();
};

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);
const performanceStats = new PerformanceMonitor();

const writeServerRuntimeSnapshot = () => {
  writeRuntimeSnapshot(
    serverRuntimeSnapshotPath,
    createRuntimeSnapshot("Pawn Language Server", {
      lastActivity: lastServerActivity,
      lastActivityAt: lastServerActivityAt,
      shutdownRequestedByClient: serverExitRequested,
      openDocumentCount: documents.all().length,
      indexedPawnFileCount: indexedPawnFiles.size,
      indexedPawnIncludeCount: indexedPawnIncludes.size,
      indexedPawnFingerprintCount: indexedPawnFingerprints.size,
      sourceTextCacheEntries: sourceTextCache.size,
      sourceTextCacheBytes: sourceTextCache.bytes,
      analysisCacheEntries: analysisCache.size,
      analysisCacheEstimatedWeight: analysisCache.weight,
      analysisCacheWeightLimit: analysisCache.maxWeight,
      completionSourceCacheEntries: completionSourceCache.size,
      completionSourceCacheEstimatedWeight: completionSourceCache.weight,
      navigationLookupCacheEntries: navigationLookupCache.size,
      navigationSourceCacheEntries: navigationSourceCache.size,
      navigationSourceCacheEstimatedWeight: navigationSourceCache.weight,
      semanticTokenRangeEntries: semanticTokensCache.size,
      semanticTokenContexts: semanticTokensContextCache.size,
      semanticTokenProjectIndexes: semanticTokensProjectSymbolsCache.size,
      colorDefineEntries: pawnColorDefineFileCache.size,
    })
  );
};



connection.onExit(() => {
  serverExitRequested = true;
  markServerActivity("LSP exit notification received");
  writeServerRuntimeSnapshot();
  appendCrashLog(
    crashLogPath,
    "Pawn Language Server",
    "Received the normal LSP exit notification from the client."
  );
});

connection.onNotification(
  "pawn/performanceEnabled",
  (params: { enabled?: boolean }) => {
    performanceStats.setEnabled(params.enabled === true);
  }
);
connection.onNotification("pawn/performanceReset", () => {
  performanceStats.reset();
});
connection.onRequest("pawn/performanceStats", () => performanceStats.snapshot());

const PARSE_DEBOUNCE_MS = 150;
const pendingParses = new Map<string, ReturnType<typeof setTimeout>>();
const indexedSymbolTexts = new Set<string>();
const analysisCache = new PawnAnalysisCache<PawnAnalysis>(
  128 * 1024 * 1024,
  96,
  (uri) => {
    indexedSymbolTexts.delete(uri);

    // Semantic token ranges and contexts hold references to the analysis.
    // Drop them with the AST cache entry so they cannot silently bypass its
    // memory budget after the LRU evicts a file.
    semanticTokensContextCache.delete(uri);
    semanticTokensProjectSymbolsCache.delete(uri);
    for (const key of semanticTokensCache.keys()) {
      if (key.startsWith(`${uri}:`)) semanticTokensCache.delete(key);
    }
  }
);

const sourceTextCache = new SourceTextCache(32 * 1024 * 1024, 2048);
// Completion sources contain compact symbol data (not AST/token streams).
// A larger bounded budget prevents repeated analysis when a workspace has
// more indexed files than can fit in the previous 24 MB cache.
const completionSourceCache = new PawnCompletionSourceCache<PawnCompletionSource>(
  2048,
  48 * 1024 * 1024
);

interface PawnNavigationMatches {
  function?: PawnFunction;
  definition?: PawnDefinition;
}
const navigationLookupCache = new Map<string, PawnNavigationMatches | null>();
const MAX_NAVIGATION_LOOKUP_CACHE_ENTRIES = 512;
// Keep enough compact indexes for large Pawn workspaces. The byte limit remains
// explicit so this does not turn into an unbounded per-file cache.
const navigationSourceCache = new PawnNavigationSourceCache(
  2048,
  64 * 1024 * 1024
);

interface NavigationSearchScopeIndex {
  functions: Map<string, string>;
  definitions: Map<string, string>;
  estimatedWeight: number;
}

interface CompletionSearchScopeIndex {
  allUris: string[];
  urisByFirstCharacter: Map<string, string[]>;
}

const navigationSearchScopeCache = new Map<string, NavigationSearchScopeIndex>();
const completionSearchScopeCache = new Map<string, CompletionSearchScopeIndex>();
const MAX_SEARCH_SCOPE_CACHE_ENTRIES = 4;
const MAX_NAVIGATION_SEARCH_SCOPE_WEIGHT = 16 * 1024 * 1024;

const invalidateSearchScopeCaches = () => {
  navigationLookupCache.clear();
  navigationSearchScopeCache.clear();
  completionSearchScopeCache.clear();
};

const touchSearchScopeCache = <T>(cache: Map<string, T>, key: string, value: T) => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_SEARCH_SCOPE_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    cache.delete(oldestKey);
  }
};
let semanticTokensRefreshSupported = false;

interface SemanticTokensProjectSymbols extends SemanticTokensDependencySnapshot {
  projectKinds: Map<string, PawnSymbol["kind"]>;
  sourceSymbols: number;
}

interface SemanticTokensContext {
  analysis: PawnAnalysis;
  projectSymbols: SemanticTokensProjectSymbols;
  documentKinds: Map<string, PawnSymbol["kind"]>;
  localSymbolsByName: Map<string, PawnSymbol[]>;
  declarations: Map<number, PawnSymbol>;
}

interface SemanticTokensCacheEntry {
  context: SemanticTokensContext;
  result: ReturnType<SemanticTokensBuilder["build"]>;
}

// Include-graph changes invalidate all contexts. Source edits invalidate only
// contexts that depend on the edited URI.
let semanticTokensGraphGeneration = 0;
const semanticTokensFileVersions = new Map<string, number>();
const bumpSemanticTokensFileVersion = (uri: string) => {
  semanticTokensFileVersions.set(uri, (semanticTokensFileVersions.get(uri) || 0) + 1);
};
const getSemanticTokensFileVersion = (uri: string) =>
  semanticTokensFileVersions.get(uri) || 0;

const getCachedAnalysis = (uri: string): PawnAnalysis | undefined =>
  analysisCache.get(uri, getSemanticTokensFileVersion(uri));

const cacheAnalysis = (uri: string, analysis: PawnAnalysis): void => {
  analysisCache.set(uri, getSemanticTokensFileVersion(uri), analysis);
};

const touchSemanticTokensProjectSymbols = (
  documentUri: string,
  projectSymbols: SemanticTokensProjectSymbols
) => {
  semanticTokensProjectSymbolsCache.delete(documentUri);
  semanticTokensProjectSymbolsCache.set(documentUri, projectSymbols);
  while (semanticTokensProjectSymbolsCache.size > MAX_SEMANTIC_TOKEN_PROJECT_INDEXES) {
    const oldestUri = semanticTokensProjectSymbolsCache.keys().next().value;
    if (oldestUri === undefined) break;
    semanticTokensProjectSymbolsCache.delete(oldestUri);
    performanceStats.count("semanticTokens.projectIndexCacheEvictions");
  }
};

const isSemanticTokensContextCurrent = (
  documentUri: string,
  context: SemanticTokensContext,
  analysis: PawnAnalysis
): boolean => performanceStats.measure("semanticTokens.contextValidation", () => {
  if (context.analysis !== analysis) {
    performanceStats.count("semanticTokens.contextValidationMisses");
    performanceStats.count("semanticTokens.contextInvalidation.documentAnalysisChanged");
    return false;
  }

  const reason = getSemanticTokensDependencyInvalidationReason(
    context.projectSymbols,
    semanticTokensGraphGeneration,
    getSemanticTokensFileVersion
  );
  if (reason) {
    performanceStats.count("semanticTokens.contextValidationMisses");
    performanceStats.count(`semanticTokens.contextInvalidation.${reason}`);
    return false;
  }

  performanceStats.count(
    "semanticTokens.contextValidationFiles",
    context.projectSymbols.sourceVersions.size
  );
  touchSemanticTokensProjectSymbols(documentUri, context.projectSymbols);
  return true;
});

// Keep a small LRU of range responses plus one symbol-resolution context per
// recently used document. The context is shared by all visible ranges.
const semanticTokensCache = new Map<string, SemanticTokensCacheEntry>();
const MAX_SEMANTIC_TOKEN_CACHE_ENTRIES = 12;
const semanticTokensContextCache = new Map<string, SemanticTokensContext>();
const MAX_SEMANTIC_TOKEN_CONTEXTS = 4;
const semanticTokensProjectSymbolsCache = new Map<string, SemanticTokensProjectSymbols>();
const MAX_SEMANTIC_TOKEN_PROJECT_INDEXES = 4;

// Workspace include index. Each path suffix points to all matching files,
// allowing includes to resolve independently of the including file's directory.
const indexedPawnFiles = new Map<string, string>();
const indexedPawnIncludes = new Map<string, PawnIncludeDirective[]>();
const indexedPawnFingerprints = new Map<string, string>();
const includePathIndex = new Map<string, Set<string>>();
const indexedPawnPathIndex = new Map<string, string>();
const configuredIncludeFileUris = new Set<string>();
let includeGraph: PawnIncludeGraph = new Map();
let configuredWorkspaceRoots: string[] = [];
let configuredIncludePaths: string[] = [];
let configuredIncludeDirectories: string[] = [];
let configuredCompilerPath = "";
let configuredFunctionSearchScope: PawnFunctionSearchScope = "includes";

const setFunctionSearchScope = (scope?: string) => {
  const nextScope: PawnFunctionSearchScope =
    scope === "compilationUnit" || scope === "workspace"
      ? scope
      : "includes";
  if (nextScope === configuredFunctionSearchScope) return;

  configuredFunctionSearchScope = nextScope;
  invalidateSearchScopeCaches();
};

const rebuildIncludeGraph = () => performanceStats.measure(
  "include.graphRebuild",
  () => {
    semanticTokensGraphGeneration++;
    invalidateSearchScopeCaches();
    includeGraph = buildPawnIncludeGraph(
      indexedPawnFiles,
      indexedPawnIncludes,
      includePathIndex,
      configuredIncludeDirectories
    );
    performanceStats.count("include.graphFiles", includeGraph.size);
  }
);

const normalizeIndexPath = (value: string) => {
  const normalized = path.normalize(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
};

const sameIncludeDirectives = (
  left: readonly PawnIncludeDirective[] | undefined,
  right: readonly PawnIncludeDirective[]
): boolean => {
  if (!left || left.length !== right.length) return false;
  return left.every((directive, index) =>
    directive.path === right[index].path && directive.mode === right[index].mode
  );
};

interface PawnFileIndexChange {
  wasIndexed: boolean;
  textChanged: boolean;
  includeDirectivesChanged: boolean;
}

const indexPawnFile = (
  uri: string,
  text?: string,
  rebuildGraph = true
): PawnFileIndexChange => {
  const wasIndexed = indexedPawnFiles.has(uri);
  const unchanged: PawnFileIndexChange = {
    wasIndexed,
    textChanged: false,
    includeDirectivesChanged: false,
  };
  if (!uri.startsWith("file:")) return unchanged;

  try {
    const filePath = path.resolve(fileURLToPath(uri));
    let textChanged = false;
    let includeDirectivesChanged = false;

    if (text !== undefined) {
      const fingerprint = createHash("sha1").update(text, "utf8").digest("hex");
      const previousFingerprint = indexedPawnFingerprints.get(uri);
      textChanged = previousFingerprint !== fingerprint;

      const directives = extractPawnIncludes(text);
      const previousDirectives = indexedPawnIncludes.get(uri);
      includeDirectivesChanged = !sameIncludeDirectives(previousDirectives, directives);

      indexedPawnFingerprints.set(uri, fingerprint);
      indexedPawnIncludes.set(uri, directives);

      if (documents.get(uri)) sourceTextCache.delete(uri);
      else sourceTextCache.set(uri, text);
    }

    if (textChanged) {
      bumpSemanticTokensFileVersion(uri);
      invalidateSearchScopeCaches();
      navigationSourceCache.delete(uri);
      completionSourceCache.delete(uri);
      indexedSymbolTexts.delete(uri);
      analysisCache.delete(uri);
    } else if (!wasIndexed) {
      invalidateSearchScopeCaches();
    }

    indexedPawnFiles.set(uri, filePath);
    indexedPawnPathIndex.set(normalizePawnPath(filePath), uri);

    const parts = filePath.split(path.sep);
    for (let index = 0; index < parts.length; index++) {
      const suffix = parts.slice(index).join(path.sep);
      if (!suffix) continue;
      const key = normalizeIndexPath(suffix);
      let matches = includePathIndex.get(key);
      if (!matches) {
        matches = new Set<string>();
        includePathIndex.set(key, matches);
      }
      matches.add(uri);
    }

    const isWorkspaceFile = configuredWorkspaceRoots.some((root) => {
      const relativePath = path.relative(root, filePath);
      return relativePath === "" ||
        (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
    });
    const isConfiguredExternalInclude = !isWorkspaceFile &&
      configuredIncludeDirectories.some((directory) => {
        const relativePath = path.relative(directory, filePath);
        return relativePath === "" ||
          (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
      });
    if (isConfiguredExternalInclude) configuredIncludeFileUris.add(uri);

    if (rebuildGraph) {
      if (!wasIndexed) {
        rebuildIncludeGraph();
      } else if (includeDirectivesChanged) {
        includeGraph = updatePawnIncludeGraph(
          includeGraph, uri, indexedPawnFiles, indexedPawnIncludes,
          includePathIndex, configuredIncludeDirectories, indexedPawnPathIndex
        );
        semanticTokensGraphGeneration++;
        invalidateSearchScopeCaches();
      }
    }

    return { wasIndexed, textChanged, includeDirectivesChanged };
  } catch {
    return unchanged;
  }
};

const unindexPawnFile = (uri: string, rebuildGraph = true) => {
  const filePath = indexedPawnFiles.get(uri);
  if (!filePath) return;

  bumpSemanticTokensFileVersion(uri);
  indexedPawnFiles.delete(uri);
  indexedPawnPathIndex.delete(normalizePawnPath(filePath));
  configuredIncludeFileUris.delete(uri);
  indexedPawnIncludes.delete(uri);
  indexedPawnFingerprints.delete(uri);
  sourceTextCache.delete(uri);
  completionSourceCache.delete(uri);
  navigationSourceCache.delete(uri);
  invalidateSearchScopeCaches();
  pawnColorDefineFileCache.delete(uri);
  indexedSymbolTexts.delete(uri);
  analysisCache.delete(uri);
  semanticTokensFileVersions.delete(uri);
  const parts = filePath.split(path.sep);

  for (let index = 0; index < parts.length; index++) {
    const suffix = parts.slice(index).join(path.sep);
    if (!suffix) continue;

    const key = normalizeIndexPath(suffix);
    const matches = includePathIndex.get(key);
    if (!matches) continue;

    matches.delete(uri);
    if (matches.size === 0) includePathIndex.delete(key);
  }

  if (rebuildGraph) rebuildIncludeGraph();
};

const isPawnSourceFile = (filename: string) =>
  /\.(?:inc|pwn|pawn|p)$/i.test(filename);

const scanIncludeDirectory = (
  directory: string,
  workspaceRoots: string[],
  maxFiles: number
) => {
  const workspaceContains = (filePath: string) => workspaceRoots.some((root) => {
    const relative = path.relative(root, filePath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });

  const directoryIsInWorkspace = workspaceRoots.some((root) => {
    const relative = path.relative(path.resolve(root), path.resolve(directory));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  // The extension already indexes every Pawn source file under workspace
  // folders. Avoid walking a whole workspace root a second time.
  if (directoryIsInWorkspace) return;

  const pending = [{ directory, depth: 0 }];
  let indexedCount = 0;

  while (pending.length > 0 && indexedCount < maxFiles) {
    const current = pending.pop()!;
    if (current.depth > 12) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.directory, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.forEach((entry) => {
      if (indexedCount >= maxFiles) return;
      if (entry.name === ".git" || entry.name === "node_modules" ||
          entry.name === ".vscode" || entry.name === "out" || entry.name === "dist") {
        return;
      }

      const fullPath = path.join(current.directory, entry.name);
      if (entry.isDirectory()) {
        pending.push({ directory: fullPath, depth: current.depth + 1 });
        return;
      }

      if (!entry.isFile() || !isPawnSourceFile(entry.name)) return;

      const absolutePath = path.resolve(fullPath);
      if (workspaceContains(absolutePath)) return;

      const uri = pathToFileURL(absolutePath).toString();
      if (indexedPawnFiles.has(uri)) return;

      try {
        const text = fs.readFileSync(absolutePath, "utf8");
        indexPawnFile(uri, text, false);
        configuredIncludeFileUris.add(uri);
        indexedCount++;
      } catch {
        // Ignore include files that are inaccessible or removed during scanning.
      }
    });
  }
};

const reloadConfiguredIncludes = () => performanceStats.measure(
  "include.reload",
  () => {
  configuredIncludeFileUris.forEach((uri) => {
    // An include file may have been opened after it was discovered. Its live
    // TextDocument is authoritative, so keep its index entry during reload.
    if (documents.get(uri)) return;

    unindexPawnFile(uri, false);
    analysisCache.delete(uri);
  });
  configuredIncludeFileUris.clear();

  const configuration = resolveIncludeConfiguration({
    workspaceRoots: configuredWorkspaceRoots,
    customIncludePaths: configuredIncludePaths,
    compilerPath: configuredCompilerPath,
  });

  configuredIncludeDirectories = configuration.includeDirectories;
  configuration.includeDirectories.forEach((directory) => {
    performanceStats.count("include.directoriesScanned");
    scanIncludeDirectory(directory, configuredWorkspaceRoots, 20000);
  });
  performanceStats.count("include.configuredFilesDiscovered", configuredIncludeFileUris.size);

  rebuildIncludeGraph();

  // Let the extension host watch external dependency folders without having
  // to duplicate pawn.json / pawn.cfg parsing on the client side.
  connection.sendNotification("pawn/includeDirectories", {
    directories: configuredIncludeDirectories,
  });
  }
);

documents.listen(connection);

connection.onInitialize((params) => {
  markServerActivity("LSP initialize request");
  semanticTokensRefreshSupported =
    params.capabilities.workspace?.semanticTokens?.refreshSupport === true;

  return {
  capabilities: {
    textDocumentSync: TextDocumentSyncKind.Full,
    completionProvider: { resolveProvider: true },
    definitionProvider: true,
    documentSymbolProvider: true,
    hoverProvider: true,
    signatureHelpProvider: { triggerCharacters: ["(", ","] },
    referencesProvider: true,
    renameProvider: true,
    semanticTokensProvider: {
      legend: {
        tokenTypes: [
          "keyword", "function", "macro", "variable", "parameter",
          "enum", "enumMember", "type", "number", "string", "comment"
        ],
        tokenModifiers: ["declaration"],
      },
      range: true,
    },
  },
  };
});

const analyzePawnMeasured = (uri: string, text: string): PawnAnalysis => {
  const startedAt = performanceStats.isEnabled ? performance.now() : 0;
  const analysis = performanceStats.measure("analysis.parse", () => {
    const tokens = performanceStats.measure(
      "analysis.tokenize",
      () => tokenizePawn(text)
    );
    const profiler: PawnAnalysisProfiler | undefined = performanceStats.isEnabled
      ? {
          start: () => performance.now(),
          end: (name, startedAt) => performanceStats.record(
            `analysis.symbolBuild.${name}`,
            performance.now() - startedAt
          ),
          count: (name, amount = 1) => performanceStats.count(
            `analysis.symbolBuild.${name}`,
            amount
          ),
        }
      : undefined;
    return performanceStats.measure(
      "analysis.symbolBuild",
      () => analyzePawn(text, tokens, profiler)
    );
  });
  performanceStats.count("analysis.filesParsed");
  performanceStats.count("analysis.tokens", analysis.tokens.length);
  performanceStats.count("analysis.symbols", analysis.symbols.length);

  if (performanceStats.isEnabled) {
    let sourcePath = uri;
    try {
      if (uri.startsWith("file:")) sourcePath = fileURLToPath(uri);
    } catch {
      // Keep the URI as a useful fallback for virtual documents.
    }
    performanceStats.recordFileAnalysis(
      sourcePath,
      Buffer.byteLength(text, "utf8"),
      analysis.tokens.length,
      analysis.symbols.length,
      performance.now() - startedAt
    );
  }
  return analysis;
};

const collectSymbols = (textDocument: TextDocument) => {
  performanceStats.measure("analysis.collectSymbols", () => {
    const text = textDocument.getText();
    const cachedAnalysis = getCachedAnalysis(textDocument.uri);
    const analysis = cachedAnalysis?.text === text
      ? cachedAnalysis
      : analyzePawnMeasured(textDocument.uri, text);
    indexedSymbolTexts.add(textDocument.uri);
    cacheAnalysis(textDocument.uri, analysis);
  });
};

const ensureSymbolsIndexed = (uri: string) => {
  const text = getDocumentText(uri);
  if (text === undefined || indexedSymbolTexts.has(uri)) return;

  const document = documents.get(uri) ||
    TextDocument.create(uri, "pawn", 1, text);
  collectSymbols(document);
};

const scheduleCollectSymbols = (
  textDocument: TextDocument,
  refreshSemanticTokens = false
) => {
  const uri = textDocument.uri;
  const pending = pendingParses.get(uri);
  if (pending) clearTimeout(pending);

  const timer = setTimeout(() => {
    pendingParses.delete(uri);
    ensureSymbolsIndexed(uri);

    // A reopened document can retain stale semantic-token state in the editor.
    // Ask the client for a fresh full token response after its analysis is ready.
    if (refreshSemanticTokens && semanticTokensRefreshSupported) {
      void connection.languages.semanticTokens.refresh();
    }
  }, PARSE_DEBOUNCE_MS);

  pendingParses.set(uri, timer);
};

documents.onDidOpen((change) => {
  markServerActivity(`Document opened: ${change.document.uri}`);
  if (change.document.uri.startsWith("file:")) {
    indexPawnFile(change.document.uri, change.document.getText());
  }
  scheduleCollectSymbols(change.document, true);
});
documents.onDidChangeContent((change) => {
  markServerActivity(`Document changed: ${change.document.uri}`);
  if (change.document.uri.startsWith("file:")) {
    indexPawnFile(change.document.uri, change.document.getText());
  }
  scheduleCollectSymbols(change.document);
});
documents.onDidClose((event) => {
  markServerActivity(`Document closed: ${event.document.uri}`);
  const pending = pendingParses.get(event.document.uri);
  if (pending) clearTimeout(pending);
  pendingParses.delete(event.document.uri);

  // A closed editor no longer needs its heavyweight parsed AST or range cache.
  // Symbols and analyses are rebuilt lazily if the file is queried again.
  analysisCache.delete(event.document.uri);
  indexedSymbolTexts.delete(event.document.uri);
  semanticTokensContextCache.delete(event.document.uri);
  semanticTokensProjectSymbolsCache.delete(event.document.uri);
  for (const key of semanticTokensCache.keys()) {
    if (key.startsWith(`${event.document.uri}:`)) semanticTokensCache.delete(key);
  }
  completionSourceCache.delete(event.document.uri);
  navigationSourceCache.delete(event.document.uri);
  invalidateSearchScopeCaches();
  sourceTextCache.delete(event.document.uri);
  pawnColorDefineFileCache.delete(event.document.uri);
});

const getIndexedUrisUnderPath = (uri: string): string[] => {
  try {
    const targetPath = path.resolve(fileURLToPath(uri));
    return Array.from(indexedPawnFiles.entries())
      .filter(([, indexedPath]) => {
        const relativePath = path.relative(targetPath, indexedPath);
        return relativePath === "" ||
          (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
      })
      .map(([indexedUri]) => indexedUri);
  } catch {
    return indexedPawnFiles.has(uri) ? [uri] : [];
  }
};

connection.onNotification(
  "pawn/indexFiles",
  (params: {
    files?: Array<{ uri: string; text: string }>;
    deleted?: string[];
    deferGraphRebuild?: boolean;
  }) => {
    markServerActivity(`Index notification: ${params.files?.length || 0} files, ${params.deleted?.length || 0} deleted`);
    return performanceStats.measure("index.notification", () => {
    performanceStats.count("index.filesReceived", params.files?.length || 0);
    performanceStats.count("index.filesDeleted", params.deleted?.length || 0);
    let needsFullGraphRebuild = false;
    let hasIndexChanges = false;
    const changedIncludeSources = new Set<string>();

    params.deleted?.forEach((deletedUri) => {
      // A filesystem watcher may report a deleted directory instead of each
      // child file. Remove both an exact file and any indexed descendants.
      const targets = getIndexedUrisUnderPath(deletedUri);
      targets.forEach((targetUri) => {
        if (!indexedPawnFiles.has(targetUri)) return;
        unindexPawnFile(targetUri, false);
        needsFullGraphRebuild = true;
        hasIndexChanges = true;
      });
    });

    params.files?.forEach((file) => {
      const change = indexPawnFile(file.uri, file.text, false);

      if (!change.wasIndexed) {
        needsFullGraphRebuild = true;
        hasIndexChanges = true;
      } else if (change.textChanged) {
        hasIndexChanges = true;
        if (change.includeDirectivesChanged) changedIncludeSources.add(file.uri);
      }
    });

    if (hasIndexChanges) {
      if (!params.deferGraphRebuild) {
        if (needsFullGraphRebuild) {
          rebuildIncludeGraph();
        } else {
          changedIncludeSources.forEach((uri) => {
            includeGraph = updatePawnIncludeGraph(
              includeGraph,
              uri,
              indexedPawnFiles,
              indexedPawnIncludes,
              includePathIndex,
              configuredIncludeDirectories,
              indexedPawnPathIndex
            );
          });
          if (changedIncludeSources.size > 0) {
            semanticTokensGraphGeneration++;
            invalidateSearchScopeCaches();
          }
        }
      }

      if (semanticTokensRefreshSupported) {
        void connection.languages.semanticTokens.refresh();
      }
    }
    });
  }
);

connection.onNotification(
  "pawn/configureIncludes",
  (params: {
    workspaceRoots?: string[];
    includePaths?: string[];
    compilerPath?: string;
    functionSearchScope?: string;
  }) => {
    markServerActivity("Include configuration updated");
    configuredWorkspaceRoots = (params.workspaceRoots || [])
      .filter((value) => typeof value === "string")
      .map((value) => path.resolve(value));
    configuredIncludePaths = (params.includePaths || [])
      .filter((value) => typeof value === "string");
    configuredCompilerPath =
      typeof params.compilerPath === "string" ? params.compilerPath : "";
    setFunctionSearchScope(params.functionSearchScope);

    reloadConfiguredIncludes();
  }
);

connection.onNotification(
  "pawn/functionSearchScope",
  (params: { scope?: string }) => {
    markServerActivity("Function search scope changed");
    setFunctionSearchScope(params.scope);
  }
);

connection.onDidChangeConfiguration(() => {
  documents.all().forEach((document) => scheduleCollectSymbols(document));
});

const getDocumentSymbols = (document: TextDocument): DocumentSymbol[] => {
  const analysis = getAnalysis(document.uri);
  if (!analysis) return [];
  const symbols: DocumentSymbol[] = [];
  const enumParents = new Map<string, DocumentSymbol>();

  const createDocumentSymbol = (
    symbol: PawnSymbol,
    kind: SymbolKind
  ): DocumentSymbol => {
    const start = document.positionAt(symbol.start);
    const end = document.positionAt(symbol.end);
    return {
      name: symbol.name,
      detail: symbol.detail,
      kind,
      range: { start, end },
      selectionRange: { start, end },
    };
  };

  analysis.symbols
    .filter((symbol) => symbol.kind === "enum")
    .forEach((symbol) => {
      const documentSymbol = createDocumentSymbol(symbol, SymbolKind.Enum);
      documentSymbol.children = [];
      enumParents.set(symbol.name, documentSymbol);
      symbols.push(documentSymbol);
    });

  analysis.symbols.forEach((symbol) => {
    let documentSymbol: DocumentSymbol | undefined;

    switch (symbol.kind) {
      case "function":
        documentSymbol = createDocumentSymbol(symbol, SymbolKind.Function);
        break;
      case "macro":
        documentSymbol = createDocumentSymbol(symbol, SymbolKind.Constant);
        break;
      case "global":
        documentSymbol = createDocumentSymbol(symbol, SymbolKind.Variable);
        break;
      case "enumMember":
        documentSymbol = createDocumentSymbol(symbol, SymbolKind.EnumMember);
        break;
      default:
        return;
    }

    if (symbol.kind === "enumMember" && symbol.detail) {
      const parent = enumParents.get(symbol.detail);
      if (parent) {
        parent.children = parent.children || [];
        parent.children.push(documentSymbol);
        return;
      }
    }

    symbols.push(documentSymbol);
  });

  const sortByPosition = (items: DocumentSymbol[]) => {
    items.sort((left, right) =>
      left.range.start.line - right.range.start.line ||
      left.range.start.character - right.range.start.character
    );
    items.forEach((item) => {
      if (item.children) sortByPosition(item.children);
    });
  };
  sortByPosition(symbols);

  return symbols;
};

connection.onDocumentSymbol((params) => {
  const document = documents.get(params.textDocument.uri);
  return document ? getDocumentSymbols(document) : [];
});

const getCompletionSearchScopeIndex = (
  uri: string,
  visibleUris: Set<string>,
  getSource: (visibleUri: string) => PawnCompletionSource | undefined
): CompletionSearchScopeIndex => {
  const cached = completionSearchScopeCache.get(uri);
  if (cached) {
    touchSearchScopeCache(completionSearchScopeCache, uri, cached);
    performanceStats.count("completion.scopeIndexCacheHits");
    return cached;
  }

  performanceStats.count("completion.scopeIndexCacheMisses");
  const allUris = Array.from(visibleUris);
  const mutableBuckets = new Map<string, string[]>();

  allUris.forEach((visibleUri) => {
    const source = getSource(visibleUri);
    if (!source?.symbolsByPrefix) return;
    source.symbolsByPrefix.forEach((_indices, key) => {
      if (key.length !== 1) return;
      const bucket = mutableBuckets.get(key);
      if (bucket) bucket.push(visibleUri);
      else mutableBuckets.set(key, [visibleUri]);
    });
  });

  const index = { allUris, urisByFirstCharacter: mutableBuckets };
  touchSearchScopeCache(completionSearchScopeCache, uri, index);
  performanceStats.count("completion.scopeIndexFiles", allUris.length);
  return index;
};

const buildCompletionItems = (
  uri: string,
  offset: number,
  prefix: string
): CompletionItem[] => {
  const visibleUris = getFunctionSearchUris(uri);
  let sourceSymbols = 0;

  const getSource = (visibleUri: string): PawnCompletionSource | undefined => {
    performanceStats.count("completion.filesVisited");
    const version = getSemanticTokensFileVersion(visibleUri);
    let source = completionSourceCache.get(visibleUri, version);

    if (source) {
      performanceStats.count("completion.sourceCacheHits");
    } else {
      performanceStats.count("completion.sourceCacheMisses");
      const analysis = performanceStats.measure(
        "completion.getAnalysis",
        () => getAnalysis(visibleUri)
      );
      if (!analysis) return undefined;

      source = createPawnCompletionSource(visibleUri, analysis.symbols);
      completionSourceCache.set(visibleUri, version, source, source.estimatedWeight);
    }

    sourceSymbols += source.symbols.length;
    return source;
  };

  const scopeIndex = getCompletionSearchScopeIndex(uri, visibleUris, getSource);
  const normalizedPrefix = prefix.toLowerCase();
  const candidateUris = normalizedPrefix
    ? scopeIndex.urisByFirstCharacter.get(normalizedPrefix[0]) || []
    : scopeIndex.allUris;

  performanceStats.count("completion.includeFiles", candidateUris.length);
  const items = performanceStats.measure(
    "completion.buildItems",
    () => buildPawnCompletionItemsFromSourceProvider(
      uri,
      offset,
      candidateUris,
      getSource,
      prefix
    )
  );

  performanceStats.count("completion.sourceSymbols", sourceSymbols);
  performanceStats.count("completion.sourceCacheEntries", completionSourceCache.size);
  performanceStats.count("completion.sourceCacheWeight", completionSourceCache.weight);
  performanceStats.count("completion.sources", candidateUris.length);
  performanceStats.count("completion.candidateItems", items.length);
  return items;
};

connection.onCompletion((params: CompletionParams): CompletionList =>
  performanceStats.measure("completion.request", () => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return { isIncomplete: false, items: [] };

    const offset = document.offsetAt(params.position);
    const prefix = performanceStats.measure("completion.prefixExtraction", () => {
      const linePrefix = document.getText({
        start: { line: params.position.line, character: 0 },
        end: params.position,
      });
      const prefixMatch = /[A-Za-z_@][A-Za-z0-9_@]*$/.exec(linePrefix);
      return prefixMatch ? prefixMatch[0].toLowerCase() : "";
    });
    const items = buildCompletionItems(params.textDocument.uri, offset, prefix);
    performanceStats.count("completion.returnedItems", items.length);

    return { isIncomplete: false, items };
  })
);

const pawnKeywords = new Set([
  "if", "else", "while", "for", "do", "switch", "case", "default",
  "return", "break", "continue", "goto", "new", "const", "static",
  "public", "stock", "native", "forward", "enum", "sizeof", "state",
  "true", "false", "defined", "operator", "assert", "exit", "sleep",
  "tagof", "and", "or", "not", "decl", "char", "bool"
]);

const getDocumentText = (uri: string): string | undefined => {
  const openDocument = documents.get(uri);
  if (openDocument) return openDocument.getText();

  const cachedText = sourceTextCache.get(uri);
  if (cachedText !== undefined) return cachedText;

  const filePath = indexedPawnFiles.get(uri);
  if (!filePath) return undefined;

  try {
    const text = fs.readFileSync(filePath, "utf8");
    sourceTextCache.set(uri, text);
    return text;
  } catch {
    sourceTextCache.delete(uri);
    return undefined;
  }
};

const getAnalysis = (uri: string): PawnAnalysis | undefined => {
  const text = getDocumentText(uri);
  if (text === undefined) return undefined;

  const cached = getCachedAnalysis(uri);
  if (cached && cached.text === text) {
    performanceStats.count("analysis.cacheHits");
    return cached;
  }

  performanceStats.count("analysis.cacheMisses");
  const analysis = analyzePawnMeasured(uri, text);
  cacheAnalysis(uri, analysis);
  return analysis;
};

interface WorkspacePawnAnalysis {
  uri: string;
  analysis: PawnAnalysis;
}

const getFunctionSearchUris = (sourceUri: string): Set<string> => {
  const workspaceUris = new Set<string>(indexedPawnFiles.keys());
  documents.all().forEach((document) => workspaceUris.add(document.uri));
  return performanceStats.measure(
    "functionSearch.scopeLookup",
    () => getPawnSearchUris(
      sourceUri,
      includeGraph,
      configuredFunctionSearchScope,
      workspaceUris
    )
  );
};

interface PawnColorDefineFileCacheEntry {
  version: number;
  definitions: PawnColorDefineExpression[];
}

// Keep lightweight #define parsing separate from full Pawn analysis. Store parsed
// definitions and a source version, not an additional full copy of every file.
const pawnColorDefineFileCache = new Map<string, PawnColorDefineFileCacheEntry>();
const MAX_PAWN_COLOR_DEFINE_CACHE_ENTRIES = 256;

// Runtime diagnostics read these caches, so register and capture the first
// snapshot only after every cache included in the snapshot has initialized.
if (crashLogPath) {
  writeServerRuntimeSnapshot();
  serverRuntimeHeartbeat = setInterval(writeServerRuntimeSnapshot, 15000);
  serverRuntimeHeartbeat.unref();

  process.on("uncaughtExceptionMonitor", (error: Error, origin: string) => {
    uncaughtExceptionLogged = true;
    writeServerRuntimeSnapshot();
    appendCrashLog(
      crashLogPath,
      "Pawn Language Server uncaught exception",
      error,
      `Origin: ${origin}\nLast activity: ${lastServerActivity}\nLast activity time: ${lastServerActivityAt}`
    );
  });

  process.on("warning", (warning: Error) => {
    appendCrashLog(
      crashLogPath,
      "Pawn Language Server process warning",
      warning,
      `Last activity: ${lastServerActivity}`
    );
  });

  process.on("beforeExit", (code) => {
    if (serverExitRequested) return;
    writeServerRuntimeSnapshot();
    appendCrashLog(
      crashLogPath,
      "Pawn Language Server beforeExit",
      `Node.js emitted beforeExit with code ${code} without an LSP exit notification.`,
      `Last activity: ${lastServerActivity}\nLast activity time: ${lastServerActivityAt}`
    );
  });

  process.on("exit", (code) => {
    if (serverRuntimeHeartbeat) clearInterval(serverRuntimeHeartbeat);
    if (!serverExitRequested || (code !== 0 && !uncaughtExceptionLogged)) {
      writeServerRuntimeSnapshot();
      appendCrashLog(
        crashLogPath,
        "Pawn Language Server process exit",
        `Process exited with code ${code}. LSP exit notification received: ${serverExitRequested}. Uncaught exception logged: ${uncaughtExceptionLogged}.`,
        `Last activity: ${lastServerActivity}\nLast activity time: ${lastServerActivityAt}`
      );
    }
  });
}

const getPawnColorDefines = (sourceUri: string): PawnColorDefine[] => {
  const includedUris = getIncludedFileUris(sourceUri, includeGraph);
  const orderedUris = Array.from(includedUris).filter((uri) => uri !== sourceUri);
  // Prefer definitions in the current source over same-named include constants.
  if (includedUris.has(sourceUri)) orderedUris.push(sourceUri);

  const merged = new Map<string, PawnColorDefineExpression>();
  orderedUris.forEach((uri) => {
    const text = getDocumentText(uri);
    if (text === undefined) return;

    const version = getSemanticTokensFileVersion(uri);
    let cached = pawnColorDefineFileCache.get(uri);
    if (!cached || cached.version !== version) {
      cached = {
        version,
        definitions: extractPawnColorDefineExpressions(text),
      };
    }

    // Promote the entry on use to keep this a true LRU.
    pawnColorDefineFileCache.delete(uri);
    pawnColorDefineFileCache.set(uri, cached);
    while (pawnColorDefineFileCache.size > MAX_PAWN_COLOR_DEFINE_CACHE_ENTRIES) {
      const oldestUri = pawnColorDefineFileCache.keys().next().value;
      if (oldestUri === undefined) break;
      pawnColorDefineFileCache.delete(oldestUri);
    }

    cached.definitions.forEach((definition) => {
      merged.set(definition.name.toLowerCase(), definition);
    });
  });

  return resolvePawnColorDefines(Array.from(merged.values()));
};

connection.onRequest(
  "pawn/colorDefines",
  (params: { uri: string }) => {
    if (!params || typeof params.uri !== "string") return [];
    return getPawnColorDefines(params.uri);
  }
);


const getWorkspaceAnalyses = (sourceUri?: string): WorkspacePawnAnalysis[] => {
  const uris = new Set<string>(indexedPawnFiles.keys());
  documents.all().forEach((document) => uris.add(document.uri));

  const visibleUris = sourceUri
    ? getFunctionSearchUris(sourceUri)
    : uris;
  performanceStats.count("workspace.analysisFiles", visibleUris.size);

  const result: WorkspacePawnAnalysis[] = [];
  performanceStats.measure("workspace.analysisPreparation", () => {
    visibleUris.forEach((uri) => {
      if (!uris.has(uri) && uri !== sourceUri) return;
      performanceStats.count("workspace.analysisFilesVisited");
      const before = getCachedAnalysis(uri);
      const text = getDocumentText(uri);
      const needsParse = text !== undefined && (!before || before.text !== text);
      if (needsParse) performanceStats.count("workspace.analysisFilesParsedOnDemand");
      const analysis = performanceStats.measure(
        "workspace.getAnalysis",
        () => getAnalysis(uri)
      );
      if (analysis) result.push({ uri, analysis });
    });
  });
  return result;
};

const resolveSymbolAt = (
  uri: string,
  document: TextDocument,
  position: Position,
  currentFileOnly = false
): { symbol: PawnSymbol; symbolUri: string; workspace: WorkspacePawnAnalysis[] } | undefined => {
  const currentAnalysis = getAnalysis(uri);
  if (!currentAnalysis) return undefined;

  const offset = document.offsetAt(position);
  if (currentFileOnly) {
    const currentSymbol = resolvePawnSymbol(
      currentAnalysis,
      uri,
      offset,
      [currentAnalysis]
    );
    if (!currentSymbol) return undefined;
    return {
      symbol: currentSymbol,
      symbolUri: uri,
      workspace: [{ uri, analysis: currentAnalysis }],
    };
  }

  const workspace = getWorkspaceAnalyses(uri);
  const symbol = resolvePawnSymbol(
    currentAnalysis,
    uri,
    offset,
    workspace.map((entry) => entry.analysis)
  );
  if (!symbol) return undefined;

  const declarationEntry = workspace.find((entry) =>
    entry.analysis.symbols.includes(symbol)
  );
  return {
    symbol,
    symbolUri: declarationEntry?.uri || uri,
    workspace,
  };
};

/**
 * Resolve a cross-file symbol without eagerly parsing every file in the search
 * scope. Files are analyzed in the configured compiler/search order and the
 * walk stops as soon as the first matching declaration is found.
 *
 * References/Rename still use getWorkspaceAnalyses because they need every
 * file's token stream. Definition and Hover only need one declaration.
 */
const resolveSymbolAtLazy = (
  uri: string,
  document: TextDocument,
  position: Position
): { symbol: PawnSymbol; symbolUri: string } | undefined =>
  performanceStats.measure("workspace.lazyResolution", () => {
    const currentAnalysis = getAnalysis(uri);
    if (!currentAnalysis) return undefined;

    const offset = document.offsetAt(position);
    const currentSymbol = resolvePawnSymbol(
      currentAnalysis,
      uri,
      offset,
      [currentAnalysis]
    );
    if (currentSymbol) return { symbol: currentSymbol, symbolUri: uri };

    const tokenMatch = findPawnTokenAtOffset(currentAnalysis.tokens, offset);
    if (!tokenMatch || tokenMatch.token.kind !== "identifier") return undefined;

    const visibleUris = getFunctionSearchUris(uri);
    for (const candidateUri of visibleUris) {
      if (candidateUri === uri) continue;
      performanceStats.count("workspace.lazyFilesVisited");

      const cachedBefore = getCachedAnalysis(candidateUri);
      const candidateText = getDocumentText(candidateUri);
      if (candidateText !== undefined &&
          (!cachedBefore || cachedBefore.text !== candidateText)) {
        performanceStats.count("workspace.lazyFilesParsedOnDemand");
      }

      const candidateAnalysis = performanceStats.measure(
        "workspace.lazyGetAnalysis",
        () => getAnalysis(candidateUri)
      );
      if (!candidateAnalysis) continue;

      const symbol = resolvePawnSymbol(
        currentAnalysis,
        uri,
        offset,
        [candidateAnalysis]
      );
      if (symbol) {
        performanceStats.count("workspace.lazyResolutionEarlyExit");
        return { symbol, symbolUri: candidateUri };
      }
    }

    return undefined;
  });

const symbolOccurrences = (
  uri: string,
  symbol: PawnSymbol,
  workspace: WorkspacePawnAnalysis[]
): Location[] => {
  return getBoundOccurrences(symbol, uri, workspace).map(({ uri: targetUri, token }) => {
    const targetAnalysis = workspace.find((entry) => entry.uri === targetUri)?.analysis;
    const targetText = targetAnalysis?.text || "";
    const targetDocument = TextDocument.create(targetUri, "pawn", 1, targetText);
    return Location.create(targetUri, {
      start: targetDocument.positionAt(token.start),
      end: targetDocument.positionAt(token.end),
    });
  });
};

connection.onReferences((params: ReferenceParams) => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return [];

  const resolved = resolveSymbolAt(document.uri, document, params.position);
  if (!resolved) return [];

  const locations = symbolOccurrences(resolved.symbolUri, resolved.symbol, resolved.workspace);
  if (params.context.includeDeclaration) return locations;

  const declarationEntry = resolved.workspace.find(
    (entry) => entry.uri === resolved.symbolUri
  );
  const declarationDocument = documents.get(resolved.symbolUri) ||
    TextDocument.create(
      resolved.symbolUri,
      "pawn",
      1,
      declarationEntry?.analysis.text || ""
    );
  const declarationPosition = declarationDocument.positionAt(resolved.symbol.start);

  return locations.filter((location) =>
    location.uri !== resolved.symbolUri ||
    location.range.start.character !== declarationPosition.character ||
    location.range.start.line !== declarationPosition.line
  );
});

connection.onRenameRequest((params: RenameParams): WorkspaceEdit | undefined => {
  if (!/^[A-Za-z_@][A-Za-z0-9_@]*$/.test(params.newName)) return undefined;

  const document = documents.get(params.textDocument.uri);
  if (!document) return undefined;

  const resolved = resolveSymbolAt(document.uri, document, params.position);
  if (!resolved) return undefined;

  const locations = symbolOccurrences(resolved.symbolUri, resolved.symbol, resolved.workspace);
  if (locations.length === 0) return undefined;

  const changes: { [uri: string]: TextEdit[] } = {};
  locations.forEach((location) => {
    if (!changes[location.uri]) changes[location.uri] = [];
    changes[location.uri].push(TextEdit.replace(location.range, params.newName));
  });

  return { changes };
});

const semanticLegend: SemanticTokensLegend = {
  tokenTypes: [
    "keyword", "function", "macro", "variable", "parameter",
    "enum", "enumMember", "type", "number", "string", "comment"
  ],
  tokenModifiers: ["declaration"],
};

const getSemanticTokensProjectSymbols = (
  documentUri: string
): SemanticTokensProjectSymbols => {
  const cached = semanticTokensProjectSymbolsCache.get(documentUri);
  const invalidationReason = cached
    ? getSemanticTokensDependencyInvalidationReason(
        cached,
        semanticTokensGraphGeneration,
        getSemanticTokensFileVersion
      )
    : undefined;

  if (cached && invalidationReason === undefined) {
    performanceStats.count("semanticTokens.projectIndexCacheHits");
    touchSemanticTokensProjectSymbols(documentUri, cached);
    return cached;
  }

  if (cached && invalidationReason) {
    performanceStats.count(
      `semanticTokens.projectIndexInvalidation.${invalidationReason}`
    );
    semanticTokensProjectSymbolsCache.delete(documentUri);
  }

  performanceStats.count("semanticTokens.projectIndexCacheMisses");
  const includedUris = performanceStats.measure(
    "semanticTokens.includeClosure",
    () => getIncludedFileUris(documentUri, includeGraph)
  );
  performanceStats.count(
    "semanticTokens.includeFiles",
    Math.max(0, includedUris.size - 1)
  );

  let sourceSymbols = 0;
  const projectKinds = new Map<string, PawnSymbol["kind"]>();
  const dependencies = performanceStats.measure(
    "semanticTokens.analysisPreparation",
    () => createSemanticTokensProjectDependencySnapshot(
      documentUri,
      semanticTokensGraphGeneration,
      includedUris,
      getSemanticTokensFileVersion,
      (uri) => {
        performanceStats.count("semanticTokens.filesVisited");
        const before = getCachedAnalysis(uri);
        const text = getDocumentText(uri);
        if (text !== undefined && (!before || before.text !== text)) {
          performanceStats.count("semanticTokens.filesParsedOnDemand");
        }
        const analysis = performanceStats.measure(
          "semanticTokens.getAnalysis",
          () => getAnalysis(uri)
        );
        if (!analysis) return undefined;

        sourceSymbols += analysis.symbols.length;
        analysis.symbols.forEach((symbol) => {
          if (!projectKinds.has(symbol.name) ||
              symbol.kind === "function" ||
              symbol.kind === "macro" ||
              symbol.kind === "enum" ||
              symbol.kind === "enumMember" ||
              symbol.kind === "type") {
            projectKinds.set(symbol.name, symbol.kind);
          }
        });
        return true;
      }
    )
  );

  const result: SemanticTokensProjectSymbols = {
    ...dependencies,
    projectKinds,
    sourceSymbols,
  };
  touchSemanticTokensProjectSymbols(documentUri, result);
  return result;
};

connection.languages.semanticTokens.onRange((params) =>
  performanceStats.measure("semanticTokens.request", () => {
  const document = documents.get(params.textDocument.uri);
  if (!document) return { data: [] };

  const rangeStart = document.offsetAt(params.range.start);
  const rangeEnd = document.offsetAt(params.range.end);
  if (rangeEnd <= rangeStart) return { data: [] };

  const analysis = getAnalysis(document.uri);
  if (!analysis) return { data: [] };

  const cacheKey = `${document.uri}:${rangeStart}:${rangeEnd}`;
  const cachedTokens = semanticTokensCache.get(cacheKey);
  if (
    cachedTokens &&
    isSemanticTokensContextCurrent(document.uri, cachedTokens.context, analysis)
  ) {
    performanceStats.count("semanticTokens.cacheHits");
    semanticTokensCache.delete(cacheKey);
    semanticTokensCache.set(cacheKey, cachedTokens);
    return cachedTokens.result;
  }
  if (cachedTokens) semanticTokensCache.delete(cacheKey);
  performanceStats.count("semanticTokens.cacheMisses");

  let context = semanticTokensContextCache.get(document.uri);
  if (
    !context ||
    !isSemanticTokensContextCurrent(document.uri, context, analysis)
  ) {
    performanceStats.count("semanticTokens.contextCacheMisses");

    // Project-wide include symbols are cached independently from the active
    // document, so ordinary edits rebuild only document-local symbol data.
    const projectSymbols = getSemanticTokensProjectSymbols(document.uri);
    performanceStats.count(
      "semanticTokens.sourceSymbols",
      projectSymbols.sourceSymbols + analysis.symbols.length
    );

    const localSymbolsByName = performanceStats.measure(
      "semanticTokens.localSymbolIndex",
      () => {
        const index = new Map<string, PawnSymbol[]>();
        analysis.symbols.forEach((symbol) => {
          if (symbol.kind !== "local" && symbol.kind !== "parameter") return;
          const matches = index.get(symbol.name) || [];
          matches.push(symbol);
          index.set(symbol.name, matches);
        });
        // Keep the most recently declared candidate first so resolving a local
        // identifier does not filter and sort the complete symbol list per token.
        index.forEach((matches) =>
          matches.sort((left, right) => right.start - left.start)
        );
        return index;
      }
    );

    const declarations = new Map<number, PawnSymbol>();
    const documentKinds = new Map<string, PawnSymbol["kind"]>();
    analysis.symbols.forEach((symbol) => {
      declarations.set(symbol.start, symbol);
      if (!documentKinds.has(symbol.name) ||
          symbol.kind === "function" ||
          symbol.kind === "macro" ||
          symbol.kind === "enum" ||
          symbol.kind === "enumMember" ||
          symbol.kind === "type") {
        documentKinds.set(symbol.name, symbol.kind);
      }
    });

    context = {
      analysis,
      projectSymbols,
      documentKinds,
      localSymbolsByName,
      declarations,
    };
    semanticTokensContextCache.delete(document.uri);
    semanticTokensContextCache.set(document.uri, context);
    while (semanticTokensContextCache.size > MAX_SEMANTIC_TOKEN_CONTEXTS) {
      const oldestUri = semanticTokensContextCache.keys().next().value;
      if (oldestUri === undefined) break;
      semanticTokensContextCache.delete(oldestUri);
      performanceStats.count("semanticTokens.contextCacheEvictions");
    }
  } else {
    performanceStats.count("semanticTokens.contextCacheHits");
    semanticTokensContextCache.delete(document.uri);
    semanticTokensContextCache.set(document.uri, context);
  }

  const {
    projectSymbols,
    documentKinds,
    localSymbolsByName,
    declarations,
  } = context;
  const projectKinds = projectSymbols.projectKinds;

  // Token arrays are ordered by source offset. Binary-search the requested
  // range so only visible tokens are classified.
  let low = 0;
  let high = analysis.tokens.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (analysis.tokens[middle].start < rangeStart) low = middle + 1;
    else high = middle;
  }
  const firstTokenIndex = low;

  low = firstTokenIndex;
  high = analysis.tokens.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (analysis.tokens[middle].start < rangeEnd) low = middle + 1;
    else high = middle;
  }
  const endTokenIndex = low;

  const typeAnnotationStarts = new Set<number>();
  for (let index = firstTokenIndex; index < endTokenIndex; index++) {
    const token = analysis.tokens[index];
    const next = analysis.tokens[index + 1];
    if (
      token.kind === "identifier" &&
      next !== undefined &&
      token.end === next.start &&
      next.kind === "punctuation" &&
      next.value === ":"
    ) {
      typeAnnotationStarts.add(token.start);
    }
  }

  const tokenTypes = semanticLegend.tokenTypes;
  const tokenTypeIndex = new Map(tokenTypes.map((type, index) => [type, index]));
  const builder = new SemanticTokensBuilder();

  let processedTokenCount = 0;
  performanceStats.measure("semanticTokens.classifyTokens", () => {
    for (let tokenIndex = firstTokenIndex; tokenIndex < endTokenIndex; tokenIndex++) {
      const token = analysis.tokens[tokenIndex];
      processedTokenCount++;
      let tokenType: string | undefined;
      let isDeclaration = false;

      if (token.kind === "comment") tokenType = "comment";
      else if (token.kind === "string") tokenType = "string";
      else if (token.kind === "number") tokenType = "number";
      else if (token.kind === "identifier") {
        const normalized = token.value.toLowerCase();
        const declaration = declarations.get(token.start);

        if (declaration) {
          isDeclaration = true;
          switch (declaration.kind) {
            case "function": tokenType = "function"; break;
            case "macro": tokenType = "macro"; break;
            case "parameter": tokenType = "parameter"; break;
            case "enum": tokenType = "enum"; break;
            case "enumMember": tokenType = "enumMember"; break;
            case "type": tokenType = "type"; break;
            default: tokenType = "variable"; break;
          }
        } else if (pawnKeywords.has(normalized)) {
          tokenType = "keyword";
        } else if (typeAnnotationStarts.has(token.start)) {
          tokenType = "type";
        } else {
          const local = localSymbolsByName.get(token.value)?.find((symbol) =>
            token.start >= symbol.scopeStart &&
            token.start <= symbol.scopeEnd &&
            symbol.start <= token.start
          );

          const kind = local?.kind || resolveSemanticTokenSymbolKind(
            projectKinds.get(token.value),
            documentKinds.get(token.value)
          );
          if (kind === "function") tokenType = "function";
          else if (kind === "macro") tokenType = "macro";
          else if (kind === "parameter") tokenType = "parameter";
          else if (kind === "enum") tokenType = "enum";
          else if (kind === "enumMember") tokenType = "enumMember";
          else if (kind === "type") tokenType = "type";
          else if (kind !== undefined) tokenType = "variable";
          else if (isPawnFunctionInvocation(analysis.tokens, tokenIndex)) {
            // Highlight calls even when their native declaration is only visible
            // through the parent gamemode's includes, not this module's closure.
            tokenType = "function";
          } else tokenType = "variable";
        }
      }

      if (!tokenType) continue;
      const typeIndex = tokenTypeIndex.get(tokenType);
      if (typeIndex === undefined) continue;

      const position = document.positionAt(token.start);
      builder.push(
        position.line,
        position.character,
        token.end - token.start,
        typeIndex,
        isDeclaration ? 1 : 0
      );
    }
  });

  const result = builder.build();
  performanceStats.count("semanticTokens.inputTokens", processedTokenCount);
  performanceStats.count("semanticTokens.outputEntries", Math.floor(result.data.length / 5));

  semanticTokensCache.delete(cacheKey);
  semanticTokensCache.set(cacheKey, {
    context,
    result,
  });
  while (semanticTokensCache.size > MAX_SEMANTIC_TOKEN_CACHE_ENTRIES) {
    const oldestKey = semanticTokensCache.keys().next().value;
    if (oldestKey === undefined) break;
    semanticTokensCache.delete(oldestKey);
  }

  return result;
  })
);

connection.onCompletionResolve((item: CompletionItem): CompletionItem => item);

connection.onHover((params: TextDocumentPositionParams): Hover | undefined =>
  performanceStats.measure("hover.request", () => {
    const doc = documents.get(params.textDocument.uri);
    if (!doc) return undefined;
    return doHover(doc, params.position);
  })
);

const getNavigationSourceIndex = (
  uri: string
): ReturnType<typeof createPawnNavigationSourceIndex> | undefined => {
  const version = getSemanticTokensFileVersion(uri);
  const cached = navigationSourceCache.get(uri, version);
  if (cached) {
    performanceStats.count("navigation.sourceCacheHits");
    return cached;
  }

  performanceStats.count("navigation.sourceCacheMisses");
  const text = getDocumentText(uri);
  if (text === undefined) return undefined;

  const document = documents.get(uri) ||
    TextDocument.create(uri, "pawn", 1, text);
  const index = performanceStats.measure(
    "navigation.indexFile",
    () => createPawnNavigationSourceIndex(document)
  );
  navigationSourceCache.set(uri, version, index);
  performanceStats.count("navigation.sourceCacheEntries", navigationSourceCache.size);
  performanceStats.count("navigation.sourceCacheWeight", navigationSourceCache.weight);
  return index;
};

const getNavigationMatches = (
  uri: string,
  identifier: string
): PawnNavigationMatches => {
  if (!identifier) return {};

  const cacheKey = uri + "\0" + identifier;
  if (navigationLookupCache.has(cacheKey)) {
    const cached = navigationLookupCache.get(cacheKey);
    navigationLookupCache.delete(cacheKey);
    navigationLookupCache.set(cacheKey, cached || null);
    performanceStats.count("navigation.lookupCacheHits");
    return cached || {};
  }

  performanceStats.count("navigation.lookupCacheMisses");
  let scopeIndex = navigationSearchScopeCache.get(uri);
  if (scopeIndex) {
    touchSearchScopeCache(navigationSearchScopeCache, uri, scopeIndex);
    performanceStats.count("navigation.scopeIndexCacheHits");
  } else {
    performanceStats.count("navigation.scopeIndexCacheMisses");
    const visibleUris = getFunctionSearchUris(uri);
    performanceStats.count("navigation.scopeIndexFilesVisited", visibleUris.size);
    const functions = new Map<string, string>();
    const definitions = new Map<string, string>();
    let estimatedWeight = 128;

    // Preserve configured URI order: the first declaration in scope wins.
    // Store only URI references here; detailed signatures stay in the bounded
    // per-file navigation cache and are loaded only for the matching file.
    for (const visibleUri of visibleUris) {
      const sourceIndex = getNavigationSourceIndex(visibleUri);
      if (!sourceIndex) continue;

      sourceIndex.functions.forEach((_fn, name) => {
        if (!functions.has(name)) {
          functions.set(name, visibleUri);
          estimatedWeight += 64 + name.length * 2 + visibleUri.length * 2;
        }
      });
      sourceIndex.definitions.forEach((_definition, name) => {
        if (!definitions.has(name)) {
          definitions.set(name, visibleUri);
          estimatedWeight += 64 + name.length * 2 + visibleUri.length * 2;
        }
      });
    }

    performanceStats.count("navigation.scopeIndexFunctions", functions.size);
    performanceStats.count("navigation.scopeIndexDefinitions", definitions.size);
    scopeIndex = { functions, definitions, estimatedWeight };
    if (estimatedWeight <= MAX_NAVIGATION_SEARCH_SCOPE_WEIGHT) {
      touchSearchScopeCache(navigationSearchScopeCache, uri, scopeIndex);
    } else {
      performanceStats.count("navigation.scopeIndexOversized");
    }
  }

  const functionUri = scopeIndex.functions.get(identifier.toLowerCase());
  const definitionUri = scopeIndex.definitions.get(identifier);
  const functionMatch = functionUri
    ? getNavigationSourceIndex(functionUri)?.functions.get(identifier.toLowerCase())
    : undefined;
  const definitionMatch = !functionMatch && definitionUri
    ? getNavigationSourceIndex(definitionUri)?.definitions.get(identifier)
    : undefined;
  const result = functionMatch || definitionMatch
    ? { function: functionMatch, definition: definitionMatch }
    : null;

  navigationLookupCache.set(cacheKey, result);
  while (navigationLookupCache.size > MAX_NAVIGATION_LOOKUP_CACHE_ENTRIES) {
    const oldestKey = navigationLookupCache.keys().next().value;
    if (oldestKey === undefined) break;
    navigationLookupCache.delete(oldestKey);
  }

  return result || {};
};

const getFunctionInSearchScope = (
  uri: string,
  identifier: string
): PawnFunction | undefined => getNavigationMatches(uri, identifier).function;

const getDefinitionInSearchScope = (
  uri: string,
  identifier: string
): PawnDefinition | undefined => getNavigationMatches(uri, identifier).definition;

const doHover = (
  document: TextDocument,
  position: Position
): Hover | undefined => {
  const content = document.getText();
  const cursorIndex = positionToIndex(content, position);
  const result = findIdentifierAtCursor(content, cursorIndex);
  const currentAnalysis = performanceStats.measure(
    "hover.currentAnalysis",
    () => getAnalysis(document.uri)
  );

  if (currentAnalysis && result.identifier) {
    const currentSymbol = performanceStats.measure(
      "hover.localSymbolResolve",
      () => resolvePawnSymbol(
        currentAnalysis,
        document.uri,
        cursorIndex,
        [currentAnalysis]
      )
    );
    if (currentSymbol) {
      return { contents: [formatPawnSymbolHover(currentSymbol)] };
    }

  }

  // Function calls can use the compact navigation index without parsing
  // other files. Restrict this fast path to call sites so an external function
  // cannot shadow a same-named variable in the active compilation scope.
  if (currentAnalysis && result.identifier) {
    const tokenMatch = findPawnTokenAtOffset(currentAnalysis.tokens, cursorIndex);
    let nextTokenIndex = (tokenMatch?.index ?? -1) + 1;
    while (
      nextTokenIndex < currentAnalysis.tokens.length &&
      currentAnalysis.tokens[nextTokenIndex].kind === "comment"
    ) nextTokenIndex++;
    if (currentAnalysis.tokens[nextTokenIndex]?.value === "(") {
      const snip = performanceStats.measure(
        "hover.functionLookup",
        () => getFunctionInSearchScope(document.uri, result.identifier)
      );
      if (snip) {
        const contents: MarkedString[] = [];
        if (snip.completion.label !== undefined) contents.push(snip.completion.label);
        if (snip.completion.documentation !== undefined) {
          contents.push(String(snip.completion.documentation));
        }
        return { contents };
      }
    }
  }

  const resolved = performanceStats.measure(
    "hover.workspaceLookup",
    () => resolveSymbolAtLazy(document.uri, document, position)
  );
  if (resolved) return { contents: [formatPawnSymbolHover(resolved.symbol)] };

  const definition = performanceStats.measure(
    "hover.definitionLookup",
    () => getDefinitionInSearchScope(document.uri, result.identifier)
  );
  if (definition) return { contents: [definition.completion.label] };

  return undefined;
};

connection.onSignatureHelp((params: SignatureHelpParams):
  | SignatureHelp
  | undefined =>
  performanceStats.measure("signatureHelp.request", () => {
    const doc = documents.get(params.textDocument.uri);
    if (!doc) return undefined;
    return doSignHelp(doc, params.position);
  })
);

const findFunctionSymbolInSearchScope = (
  uri: string,
  identifier: string
): { analysis: PawnAnalysis; symbol: PawnSymbol } | undefined => {
  const visibleUris = getFunctionSearchUris(uri);

  for (const visibleUri of visibleUris) {
    ensureSymbolsIndexed(visibleUri);
    const analysis = getAnalysis(visibleUri);
    if (!analysis) continue;
    const symbol = analysis.symbols.find((candidate) =>
      (candidate.kind === "function" || candidate.kind === "macro") &&
      candidate.name.toLowerCase() === identifier.toLowerCase()
    );
    if (symbol) return { analysis, symbol };
  }
  return undefined;
};

const getFunctionSignatureParameters = (
  analysis: PawnAnalysis,
  symbol: PawnSymbol
): Array<{ label: string }> => {
  const nameIndex = analysis.tokens.findIndex((token) =>
    token.kind === "identifier" && token.start === symbol.start
  );
  if (nameIndex < 0 || analysis.tokens[nameIndex + 1]?.value !== "(") return [];

  const parameters: Array<{ label: string }> = [];
  let segmentStart = nameIndex + 2;
  let roundDepth = 0;
  let squareDepth = 0;
  let curlyDepth = 0;

  for (let index = nameIndex + 2; index < analysis.tokens.length; index++) {
    const token = analysis.tokens[index];
    if (token.kind !== "punctuation") continue;

    if (token.value === "(") roundDepth++;
    else if (token.value === ")") {
      if (roundDepth === 0 && squareDepth === 0 && curlyDepth === 0) {
        if (segmentStart < index) {
          parameters.push({
            label: analysis.text.slice(
              analysis.tokens[segmentStart].start,
              analysis.tokens[index - 1].end
            ).trim()
          });
        }
        break;
      }
      roundDepth--;
    } else if (token.value === "[") squareDepth++;
    else if (token.value === "]") squareDepth = Math.max(0, squareDepth - 1);
    else if (token.value === "{") curlyDepth++;
    else if (token.value === "}") curlyDepth = Math.max(0, curlyDepth - 1);
    else if (
      token.value === "," &&
      roundDepth === 0 && squareDepth === 0 && curlyDepth === 0
    ) {
      if (segmentStart < index) {
        parameters.push({
          label: analysis.text.slice(
            analysis.tokens[segmentStart].start,
            analysis.tokens[index - 1].end
          ).trim()
        });
      }
      segmentStart = index + 1;
    }
  }

  return parameters;
};

const doSignHelp = (
  document: TextDocument,
  position: Position
): SignatureHelp | undefined => {
  const content = document.getText();
  const cursorIndex = positionToIndex(content, position);
  const result = findFunctionIdentifier(content, cursorIndex);
  if (result.identifier === "") return undefined;

  const resolved = findFunctionSymbolInSearchScope(
    document.uri,
    result.identifier
  );
  const snip = getFunctionInSearchScope(document.uri, result.identifier);
  if (!resolved && !snip) return undefined;

  const macroSignature = resolved?.symbol.kind === "macro"
    ? getPawnMacroSignature(resolved.symbol)
    : undefined;
  const symbolParameters = resolved
    ? getPawnSignatureParameters(resolved.symbol)
    : undefined;
  const parameters = macroSignature?.parameters ||
    symbolParameters ||
    (resolved
      ? getFunctionSignatureParameters(resolved.analysis, resolved.symbol)
      : snip?.params || []);
  const functionSignature = resolved?.symbol.kind === "function"
    ? formatPawnFunctionSignature(resolved.symbol)
    : undefined;

  return {
    activeParameter: parameters.length > 0
      ? Math.min(result.parameterIndex, parameters.length - 1)
      : 0,
    activeSignature: 0,
    signatures: [{
      label: macroSignature?.label ||
        functionSignature ||
        resolved?.symbol.detail ||
        snip?.completion.label ||
        result.identifier,
      parameters,
      documentation: macroSignature?.documentation ||
        resolved?.symbol.documentation ||
        snip?.completion.documentation,
    }],
  };
};

const resolveIncludeDefinition = (
  document: TextDocument,
  position: Position
): Location | Location[] | undefined => {
  const lines = document.getText().split(/\r?\n/);
  const line = lines[position.line];
  if (line === undefined) return undefined;

  const match = /^\s*#\s*include\s*(?:([<"])([^">]+)([>"])|([^\s]+))/i.exec(line);
  if (!match) return undefined;
  if ((match[1] === "<" && match[3] !== ">") ||
      (match[1] === '"' && match[3] !== '"')) return undefined;

  const includePath = (match[2] || match[4] || "").trim();
  const includeMode: PawnIncludeMode = match[1] === "<" ? "system" : "quoted";
  const pathStart = line.indexOf(includePath);
  if (
    position.character < pathStart ||
    position.character > pathStart + includePath.length
  ) {
    return undefined;
  }

  try {
    if (!document.uri.startsWith("file:")) return undefined;

    const matchingUris = resolveIncludeUris(
      document.uri,
      includePath,
      includeMode,
      indexedPawnFiles,
      includePathIndex,
      configuredIncludeDirectories,
      indexedPawnPathIndex
    );

    const locations = matchingUris.map((uri) =>
      Location.create(uri, {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      })
    );

    if (locations.length === 1) return locations[0];
    if (locations.length > 1) return locations;
    return undefined;
  } catch {
    // Ignore unsupported document schemes and malformed or inaccessible paths.
    return undefined;
  }
};

const resolveIndexedFunctionDefinition = (
  document: TextDocument,
  position: Position
) => {
  // This is a hot path. Do not trigger a complete parse just to discover
  // whether the clicked identifier is a function call. Document changes are
  // parsed in the background; when the current analysis is not ready, the
  // regular definition resolver below remains the correctness fallback.
  const analysis = getCachedAnalysis(document.uri);
  if (!analysis) return undefined;

  const offset = document.offsetAt(position);
  const tokenMatch = findPawnTokenAtOffset(analysis.tokens, offset);
  const token = tokenMatch?.token;
  if (!token || token.kind !== "identifier") return undefined;

  const sameNameSymbols = analysis.symbolsByName?.get(token.value) ||
    analysis.symbols.filter((symbol) => symbol.name === token.value);

  // Preserve local-variable and declaration precedence without scanning every
  // symbol in a large source file.
  const localShadow = sameNameSymbols.some((symbol) =>
    (symbol.kind === "local" || symbol.kind === "parameter") &&
    offset >= symbol.scopeStart &&
    offset <= symbol.scopeEnd &&
    symbol.start <= offset
  );
  if (localShadow) return undefined;

  const declarationAtCursor = sameNameSymbols.some((symbol) =>
    symbol.start <= offset && offset <= symbol.end
  );
  if (declarationAtCursor) return undefined;

  let nextTokenIndex = (tokenMatch?.index ?? -1) + 1;
  while (
    nextTokenIndex < analysis.tokens.length &&
    analysis.tokens[nextTokenIndex].kind === "comment"
  ) nextTokenIndex++;
  const nextToken = analysis.tokens[nextTokenIndex];
  if (nextToken?.value !== "(") return undefined;

  const functionSymbol = getFunctionInSearchScope(document.uri, token.value);
  if (functionSymbol) return functionSymbol.definition;

  const definition = getDefinitionInSearchScope(document.uri, token.value);
  return definition?.definition;
};

connection.onDefinition((params: DefinitionParams) =>
  performanceStats.measure("definition.request", () => {
    const doc = documents.get(params.textDocument.uri);
    if (!doc) return undefined;

    const includeDefinition = performanceStats.measure(
      "definition.includeLookup",
      () => resolveIncludeDefinition(doc, params.position)
    );
    if (includeDefinition) return includeDefinition;

    const indexedFunctionDefinition = performanceStats.measure(
      "definition.indexedFunctionLookup",
      () => resolveIndexedFunctionDefinition(doc, params.position)
    );
    if (indexedFunctionDefinition) return indexedFunctionDefinition;

    const currentFileResolved = performanceStats.measure(
      "definition.currentFileResolve",
      () => resolveSymbolAt(doc.uri, doc, params.position, true)
    );
    if (currentFileResolved) {
      const targetDocument = documents.get(doc.uri) || doc;
      return Location.create(doc.uri, {
        start: targetDocument.positionAt(currentFileResolved.symbol.start),
        end: targetDocument.positionAt(currentFileResolved.symbol.end),
      });
    }

    // The first indexed lookup may have skipped an uncached active document.
    // Retry now that currentFileResolve has populated its analysis cache.
    const indexedDefinition = performanceStats.measure(
      "definition.indexedFunctionLookupAfterAnalysis",
      () => resolveIndexedFunctionDefinition(doc, params.position)
    );
    if (indexedDefinition) return indexedDefinition;

    const resolved = performanceStats.measure(
      "definition.workspaceResolve",
      () => resolveSymbolAtLazy(doc.uri, doc, params.position)
    );
    if (resolved) {
      const targetText = getDocumentText(resolved.symbolUri) || "";
      const targetDocument = documents.get(resolved.symbolUri) ||
        TextDocument.create(resolved.symbolUri, "pawn", 1, targetText);

      return Location.create(resolved.symbolUri, {
        start: targetDocument.positionAt(resolved.symbol.start),
        end: targetDocument.positionAt(resolved.symbol.end),
      });
    }

    return undefined;
  })
);

const doGoToDef = (document: TextDocument, position: Position) => {
  const includeDefinition = resolveIncludeDefinition(document, position);
  if (includeDefinition) return includeDefinition;

  const content = document.getText();
  const cursorIndex = positionToIndex(content, position);
  const result = findIdentifierAtCursor(content, cursorIndex);
  const functionSymbol = getFunctionInSearchScope(document.uri, result.identifier);
  if (functionSymbol) return functionSymbol.definition;

  const definition = getDefinitionInSearchScope(document.uri, result.identifier);
  if (definition) return definition.definition;

  return undefined;
};

connection.listen();
