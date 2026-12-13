const assert = require("node:assert/strict");
const { PawnAnalysisCache } = require("../out/server/analysisCache.js");

const evicted = [];
const cache = new PawnAnalysisCache(800, 3, (uri) => evicted.push(uri));
const analysis = (text, tokenCount, symbolCount = 0) => ({
  text,
  tokens: Array.from({ length: tokenCount }, () => ({})),
  symbols: Array.from({ length: symbolCount }, () => ({})),
});

cache.set("a.inc", 1, analysis("a", 4));
cache.set("b.inc", 1, analysis("b", 4));
assert.equal(cache.get("a.inc", 1).text, "a", "get should promote an entry in the LRU");
cache.set("c.inc", 1, analysis("c", 4));
assert.equal(cache.get("b.inc", 1), undefined, "least-recently-used analysis should be evicted");
assert.deepEqual(evicted, ["b.inc"]);
assert.ok(cache.weight <= cache.maxWeight);

cache.set("stale.inc", 1, analysis("old", 2));
assert.equal(cache.get("stale.inc", 2), undefined, "version changes should discard stale entries");
assert.ok(evicted.includes("stale.inc"));

cache.set("large-open.pwn", 2, analysis("large", 30), new Set(["large-open.pwn"]));
assert.equal(cache.get("large-open.pwn", 2).text, "large", "open documents can be pinned over budget");
assert.ok(cache.weight > cache.maxWeight, "an explicitly pinned open document may exceed the cache budget");

assert.equal(cache.set("huge-closed.inc", 1, analysis("huge", 40)), false,
  "oversized closed files should not be retained");
assert.equal(cache.get("huge-closed.inc", 1), undefined);

cache.clear();
assert.equal(cache.size, 0);
assert.equal(cache.weight, 0);
console.log("Pawn analysis cache tests passed.");
