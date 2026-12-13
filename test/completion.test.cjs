const assert = require("node:assert/strict");

const { analyzePawn } = require("../out/server/analysis.js");
const {
  buildPawnCompletionItems,
  buildPawnCompletionItemsFromSourceProvider,
  createPawnCompletionSource,
  getPawnMacroSignature
} = require("../out/server/completion.js");
const { findFunctionIdentifier } = require("../out/server/function.js");
const {
  formatPawnFunctionSignature,
  formatPawnSymbolHover,
  formatPawnCompletionDetail,
  getPawnSignatureParameters
} = require("../out/server/symbolDisplay.js");

const mainUri = "file:///workspace/gamemodes/main.pwn";
const includeUri = "file:///workspace/dependencies/project.inc";

const mainText = [
  "new g_Total;",
  "enum E_STATE { E_STATE_ID, E_STATE_ACTIVE }",
  "#define MAX_COUNT 100",
  "native GetUserName(playerid, name[], size);",
  "public OnPlayerConnect(playerid) {",
  "    new localValue;",
  "    localValue = 1;",
  "    {",
  "        new bool:localValue;",
  "        new nestedValue;",
  "        nestedValue = 2;",
  "        |",
  "    }",
  "    new declaredAfterCursor;",
  "}"
].join("\n");

const cursorOffset = mainText.indexOf("|");
const cleanMainText = mainText.replace("|", "");

const includeText = [
  "new G_TOTAL;",
  "new g_IncludeTotal;",
  "new g_Precedence;",
  "#define SUM(%1,%2) ((%1)+(%2))",
  "#define ARRAY_VALUE[%1] ArrayValues[%1]",
  "#define INCLUDE_LIMIT 10",
  "enum E_INCLUDE_STATE { E_INCLUDE_ACTIVE, E_INCLUDE_DISABLED }",
  "stock IncludedFunction(value) {",
  "    new hiddenIncludeLocal;",
  "    return value;",
  "}"
].join("\n");

const mainAnalysis = analyzePawn(cleanMainText);
const includeAnalysis = analyzePawn(includeText);
const secondIncludeUri = "file:///workspace/dependencies/second.inc";
const secondIncludeAnalysis = analyzePawn("new bool:g_Precedence;");
const items = buildPawnCompletionItems(mainUri, cursorOffset, [
  { uri: mainUri, symbols: mainAnalysis.symbols },
  { uri: includeUri, symbols: includeAnalysis.symbols },
  { uri: secondIncludeUri, symbols: secondIncludeAnalysis.symbols }
]);
const byName = new Map(items.map((item) => [item.label.toLowerCase(), item]));

const prefixedItems = buildPawnCompletionItems(mainUri, cursorOffset, [
  { uri: mainUri, symbols: mainAnalysis.symbols },
  { uri: includeUri, symbols: includeAnalysis.symbols },
  { uri: secondIncludeUri, symbols: secondIncludeAnalysis.symbols }
], "G_IN");
assert.ok(prefixedItems.length > 0, "prefix filtering should retain matching symbols");
assert.ok(
  prefixedItems.every((item) =>
    String(item.filterText || item.label).toLowerCase().startsWith("g_in")
  ),
  "prefix filtering should be case-insensitive and return only matching names"
);
assert.ok(
  prefixedItems.some((item) => item.filterText === "g_IncludeTotal"),
  "prefix filtering should preserve matching symbols from included files"
);
const indexedCompletionSources = [
  createPawnCompletionSource(mainUri, mainAnalysis.symbols),
  createPawnCompletionSource(includeUri, includeAnalysis.symbols),
  createPawnCompletionSource(secondIncludeUri, secondIncludeAnalysis.symbols)
];
const indexedPrefixedItems = buildPawnCompletionItems(
  mainUri,
  cursorOffset,
  indexedCompletionSources,
  "G_IN"
);

const completionSourcesByUri = new Map(
  indexedCompletionSources.map((source) => [source.uri, source])
);
const streamedPrefixedItems = buildPawnCompletionItemsFromSourceProvider(
  mainUri,
  cursorOffset,
  [mainUri, includeUri, secondIncludeUri],
  (uri) => completionSourcesByUri.get(uri),
  "G_IN"
);
assert.deepEqual(
  streamedPrefixedItems.map((item) => item.filterText),
  indexedPrefixedItems.map((item) => item.filterText),
  "streamed per-file completion must preserve the same candidate ordering"
);
assert.deepEqual(
  indexedPrefixedItems.map((item) => item.filterText),
  prefixedItems.map((item) => item.filterText),
  "prefix-indexed completion should return the same candidates as a full scan"
);
assert.ok(
  indexedCompletionSources[1].symbolsByPrefix.has("g_"),
  "completion sources should pre-index two-character prefixes"
);
assert.ok(
  !prefixedItems.some((item) => item.filterText === "IncludedFunction"),
  "prefix filtering should skip non-matching functions before creating completion items"
);
const keywordPrefixItems = buildPawnCompletionItems(mainUri, cursorOffset, [
  { uri: mainUri, symbols: mainAnalysis.symbols }
], "ret");
assert.deepEqual(
  keywordPrefixItems.map((item) => item.filterText),
  ["return"],
  "prefix filtering should also apply to Pawn keywords"
);

assert.ok(byName.has("localvalue"), "visible local variable should be suggested");
assert.ok(byName.has("nestedvalue"), "local variable in the active nested block should be suggested");
assert.ok(byName.has("playerid"), "function parameters should be suggested inside the function");
assert.ok(!byName.has("declaredaftercursor"), "locals declared after the cursor must not be suggested");
assert.ok(!byName.has("hiddenincludelocal"), "locals from included files must not leak into the current scope");

assert.ok(byName.has("getusername"), "native functions should be suggested");
assert.ok(byName.has("includedfunction"), "functions from resolved includes should be suggested");
assert.ok(byName.has("g_includetotal"), "globals from resolved includes should be suggested");
assert.ok(byName.has("max_count"), "simple macros should be suggested");
const sumSymbol = includeAnalysis.symbols.find(
  (symbol) => symbol.kind === "macro" && symbol.name === "SUM"
);
const sumItem = items.find((item) => item.filterText === "SUM");
assert.ok(sumItem, "parameterized macro should be offered by completion");
assert.equal(sumItem.label, "SUM(%1, %2)", "macro completion should show its Pawn placeholders");
assert.equal(sumItem.insertText, "SUM($1,$2)$0", "macro completion should insert tab stops for each argument");
assert.equal(sumItem.insertTextFormat, 2, "parameterized macro completion should use snippet insertion");

const sumSignature = getPawnMacroSignature(sumSymbol);
assert.equal(sumSignature.label, "SUM(%1, %2)", "macro Signature Help should show the pattern");
assert.deepEqual(sumSignature.parameters, [{ label: "%1" }, { label: "%2" }]);
assert.equal(
  items.find((item) => item.filterText === "ARRAY_VALUE").insertText,
  "ARRAY_VALUE[$1]$0",
  "bracket-pattern macros should insert their matching syntax"
);
assert.ok(byName.has("e_include_active"), "enum members from includes should be suggested");
assert.ok(byName.has("return"), "Pawn keywords should be suggested");

assert.equal(
  items.filter((item) => item.label.toLowerCase() === "g_total").length,
  1,
  "symbols with case-only name differences should be deduplicated"
);
assert.equal(
  byName.get("localvalue").detail,
  "Local variable · bool",
  "completion should show the tag of the innermost visible declaration"
);
assert.equal(
  byName.get("g_precedence").detail,
  "g_Precedence",
  "the first resolved include should win when included libraries expose the same symbol"
);
assert.ok(byName.has("if"), "control-flow keywords should be suggested");
assert.ok(byName.has("bool"), "Pawn tags and built-in types should be suggested");

const nestedCall = 'Outer(first, Nested(1, 2), "text, with comma", values[1, 2], ';
assert.deepEqual(
  findFunctionIdentifier(nestedCall, nestedCall.length),
  { identifier: "Outer", parameterIndex: 4 },
  "Signature Help should count only top-level arguments and ignore commas in nested calls, strings and indexes"
);

const innerCall = "Outer(first, Nested(value, ";
assert.deepEqual(
  findFunctionIdentifier(innerCall, innerCall.length),
  { identifier: "Nested", parameterIndex: 1 },
  "Signature Help should select the innermost unfinished call"
);

assert.deepEqual(
  findFunctionIdentifier("SomeStatement; notACall", "SomeStatement; notACall".length),
  { identifier: "", parameterIndex: 0 },
  "Signature Help should not attach to a previous completed statement"
);

const macroCall = "SUM(first, Nested(1, 2), ";
assert.deepEqual(
  findFunctionIdentifier(macroCall, macroCall.length),
  { identifier: "SUM", parameterIndex: 2 },
  "macro argument counting should ignore commas in nested calls"
);

const bracketMacroCall = "ARRAY_VALUE[playerid, ";
assert.deepEqual(
  findFunctionIdentifier(bracketMacroCall, bracketMacroCall.length),
  { identifier: "ARRAY_VALUE", parameterIndex: 1 },
  "Signature Help should also recognize Pawn macros that use bracket patterns"
);

const stringCall = 'SUM("first, value", ';
assert.deepEqual(
  findFunctionIdentifier(stringCall, stringCall.length),
  { identifier: "SUM", parameterIndex: 1 },
  "commas inside string arguments should not affect macro Signature Help"
);

console.log("Pawn completion and signature help tests passed.");


const signatureAnalysis = analyzePawn([
  "stock Float:Calculate(Float:left, const Float:right[]) {",
  "    return left + right[0];",
  "}"
].join("\n"));
const calculate = signatureAnalysis.symbols.find(
  (symbol) => symbol.kind === "function" && symbol.name === "Calculate"
);
assert.equal(
  formatPawnFunctionSignature(calculate),
  "Float:Calculate(Float:left, const Float:right[])",
  "function signature display should include return and parameter tags"
);
assert.deepEqual(
  getPawnSignatureParameters(calculate),
  [{ label: "Float:left" }, { label: "const Float:right[]" }],
  "Signature Help parameters should preserve tag and array declarations"
);
assert.match(
  formatPawnSymbolHover(calculate),
  /Returns:\*\* Float/,
  "function Hover should display its return tag"
);
assert.match(
  formatPawnSymbolHover(calculate),
  /Float:right\[\]/,
  "function Hover should display parameter tags and array markers"
);
assert.equal(
  formatPawnCompletionDetail(calculate),
  "Function · returns Float",
  "function completion should show its return tag"
);
const healthSymbol = analyzePawn("new Float:health;").symbols.find(
  (symbol) => symbol.name === "health" && symbol.kind === "global"
);
assert.match(
  formatPawnSymbolHover(healthSymbol),
  /health.*Float/,
  "variable Hover should show its tag"
);
assert.equal(
  formatPawnCompletionDetail(healthSymbol),
  "Global variable · Float",
  "variable completion should show its tag"
);
