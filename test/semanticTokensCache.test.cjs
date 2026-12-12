const assert = require("node:assert/strict");
const {
  createSemanticTokensProjectDependencySnapshot,
  getSemanticTokensDependencyInvalidationReason,
  resolveSemanticTokenSymbolKind,
  isSemanticTokensDependencySnapshotCurrent
} = require("../out/server/semanticTokensCache.js");

const versions = new Map([["main.pwn", 3], ["helpers.inc", 7], ["unrelated.inc", 1]]);
const analyses = new Map([
  ["main.pwn", { name: "main" }],
  ["helpers.inc", { name: "include" }],
  ["unrelated.inc", { name: "unrelated" }]
]);
const snapshot = {
  graphGeneration: 12,
  sourceVersions: new Map([["main.pwn", 3], ["helpers.inc", 7]])
};
const validate = (value = snapshot, graph = 12) =>
  isSemanticTokensDependencySnapshotCurrent(value, graph, (uri) => versions.get(uri) || 0);

assert.equal(validate(), true, "unchanged dependencies should keep the context valid");
assert.equal(getSemanticTokensDependencyInvalidationReason(snapshot, 12, (uri) => versions.get(uri) || 0), undefined);
versions.set("unrelated.inc", 2);
analyses.set("unrelated.inc", { name: "unrelated-v2" });
assert.equal(validate(), true, "unrelated file changes must not invalidate the context");
versions.set("helpers.inc", 8);
assert.equal(validate(), false, "an included source edit must invalidate the context");
assert.equal(getSemanticTokensDependencyInvalidationReason(snapshot, 12, (uri) => versions.get(uri) || 0), "sourceVersionChanged");
versions.set("helpers.inc", 7);
analyses.delete("helpers.inc");
assert.equal(validate(), true, "evicting an AST must not invalidate an unchanged project symbol index");
assert.equal(getSemanticTokensDependencyInvalidationReason(snapshot, 13, (uri) => versions.get(uri) || 0), "graphChanged");

const projectSnapshot = createSemanticTokensProjectDependencySnapshot(
  "main.pwn", 12, ["main.pwn", "helpers.inc", "unrelated.inc"],
  (uri) => versions.get(uri) || 0,
  (uri) => analyses.get(uri)
);
assert.deepEqual(Array.from(projectSnapshot.sourceVersions.keys()), ["unrelated.inc"],
  "only analyzed includes should be tracked, without retaining their AST objects");

assert.equal(resolveSemanticTokenSymbolKind("function", "global"), "function");
assert.equal(resolveSemanticTokenSymbolKind("global", "enum"), "enum");
assert.equal(resolveSemanticTokenSymbolKind(undefined, "macro"), "macro");
console.log("Semantic token dependency cache tests passed.");
