const assert = require("node:assert/strict");
const { TextDocument } = require("vscode-languageserver-textdocument");
const { findPawnFunctionByName } = require("../out/server/function.js");
const { findPawnDefinitionByName } = require("../out/server/definition.js");
const {
  createPawnNavigationSourceIndex,
  PawnNavigationSourceCache
} = require("../out/server/navigationIndex.js");

const uri = "file:///workspace/navigation.inc";
const text = [
  "forward Float:Calculate(Float:value, amount);",
  "/**",
  " * Calculate documentation.",
  " */",
  "stock Float:Calculate(Float:value, amount) { return value; }",
  "#define MAX_VALUE 10",
  "#define OTHER_VALUE 20"
].join("\n");
const document = TextDocument.create(uri, "pawn", 1, text);

const fn = findPawnFunctionByName(document, "calculate");
assert.ok(fn, "function name matching should be case-insensitive");
assert.equal(fn.uri, uri);
assert.equal(fn.completion.label, "Float:Calculate(Float:value, amount)");
assert.deepEqual(fn.params, [{ label: "Float:value" }, { label: "amount" }]);
assert.match(String(fn.completion.documentation), /Calculate documentation/);
assert.deepEqual(fn.definition.range, {
  start: { line: 4, character: 12 },
  end: { line: 4, character: 21 }
});
assert.equal(findPawnFunctionByName(document, "missing"), undefined);

const definition = findPawnDefinitionByName(document, "MAX_VALUE");
assert.ok(definition, "exact-name #define should be found");
assert.equal(definition.definition.range.start.line, 5);
assert.equal(definition.definition.range.start.character, 8);
assert.equal(findPawnDefinitionByName(document, "max_value"), undefined,
  "#define lookup must preserve case-sensitive behavior");

console.log("Pawn targeted navigation tests passed.");


const navigationIndex = createPawnNavigationSourceIndex(document);
assert.ok(navigationIndex.functions.has("calculate"));
assert.equal(navigationIndex.functions.get("calculate").definition.range.start.line, 4,
  "navigation index should retain the later implementation for a forward prototype");
assert.ok(navigationIndex.definitions.has("MAX_VALUE"));
assert.ok(navigationIndex.estimatedWeight > 0);

const caseVariants = TextDocument.create(
  "file:///workspace/case-variants.inc",
  "pawn",
  1,
  ["stock FirstCase() {}", "stock firstcase() {}"].join("\n")
);
const caseIndex = createPawnNavigationSourceIndex(caseVariants);
assert.equal(caseIndex.functions.get("firstcase").definition.range.start.line, 0,
  "the first case-insensitive key should preserve the legacy map lookup order");

const navigationCache = new PawnNavigationSourceCache(1, 100000);
assert.equal(navigationCache.set(uri, 1, navigationIndex), true);
assert.equal(navigationCache.get(uri, 1), navigationIndex);
assert.equal(navigationCache.get(uri, 2), undefined,
  "a changed source version must invalidate its file index");
assert.equal(navigationCache.size, 0);
assert.equal(navigationCache.set(uri, 1, navigationIndex), true);
const emptyDocument = TextDocument.create(
  "file:///workspace/empty.inc",
  "pawn",
  1,
  ""
);
const emptyIndex = createPawnNavigationSourceIndex(emptyDocument);
assert.equal(navigationCache.set(emptyDocument.uri, 1, emptyIndex), true,
  "bounded cache should accept a smaller second source");
assert.equal(navigationCache.get(uri, 1), undefined,
  "navigation source indexes should be evicted by the LRU entry limit");
assert.equal(navigationCache.weight, emptyIndex.estimatedWeight);
navigationCache.clear();
assert.equal(navigationCache.size, 0);
assert.equal(navigationCache.weight, 0);
