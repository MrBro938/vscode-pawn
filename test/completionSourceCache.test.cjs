const assert = require("node:assert/strict");
const {
  CompletionSourcesCache,
  PawnCompletionSourceCache,
  refreshReadyCompletionSources
} = require("../out/server/completionSourceCache.js");

const cache = new CompletionSourcesCache(2);
let builds = 0;
const build = (value) => () => {
  builds++;
  return { value };
};

const first = cache.getOrCreate("main.pwn", build("initial"));
assert.equal(first.cacheHit, false);
assert.deepEqual(first.value, { value: "initial" });

const repeated = cache.getOrCreate("main.pwn", build("stale"));
assert.equal(repeated.cacheHit, true);
assert.equal(repeated.value, first.value, "cached prepared sources should be reused");
assert.equal(builds, 1, "cache hits must not rebuild prepared sources");

cache.getOrCreate("other.pwn", build("other"));
cache.getOrCreate("third.pwn", build("third"));
const rebuiltAfterEviction = cache.getOrCreate("main.pwn", build("after-eviction"));
assert.equal(rebuiltAfterEviction.cacheHit, false, "least recently used entries should be evicted");
assert.deepEqual(rebuiltAfterEviction.value, { value: "after-eviction" });

const iteratedValues = [];
cache.forEachValue((value) => iteratedValues.push(value.value));
assert.ok(iteratedValues.includes("other") || iteratedValues.includes("third"),
  "cache iteration should expose current LRU values for dependency invalidation");

const staleUris = new Set(["main.pwn", "dependency.inc"]);
const refreshedUris = [];
const deferredCount = refreshReadyCompletionSources(
  staleUris,
  (uri) => uri === "dependency.inc",
  (uri) => refreshedUris.push(uri)
);
assert.equal(deferredCount, 1, "pending documents should be deferred");
assert.deepEqual(refreshedUris, ["dependency.inc"], "ready sources should refresh immediately");
assert.deepEqual([...staleUris], ["main.pwn"], "deferred sources should remain stale for the next request");

const completedRefreshCount = refreshReadyCompletionSources(
  staleUris,
  () => true,
  (uri) => refreshedUris.push(uri)
);
assert.equal(completedRefreshCount, 0);
assert.deepEqual([...staleUris], [], "a completed background parse should clear the stale entry");
assert.deepEqual(refreshedUris, ["dependency.inc", "main.pwn"]);

cache.clear();
const rebuiltAfterInvalidation = cache.getOrCreate("main.pwn", build("after-change"));
assert.equal(rebuiltAfterInvalidation.cacheHit, false, "source changes must be able to invalidate cached snapshots");
assert.deepEqual(rebuiltAfterInvalidation.value, { value: "after-change" });
assert.equal(cache.size, 1, "cache should expose its current size");
assert.equal(cache.delete("main.pwn"), true, "closing a document should release its snapshot");
assert.equal(cache.delete("main.pwn"), false);
assert.equal(cache.size, 0);

console.log("Completion source cache tests passed.");


const weightedCache = new PawnCompletionSourceCache(3, 10);
assert.equal(weightedCache.set("main.pwn", 1, { name: "main" }, 4), true);
assert.equal(weightedCache.set("include.inc", 1, { name: "include" }, 4), true);
assert.equal(weightedCache.get("main.pwn", 1).name, "main",
  "weighted cache hits should promote the source");
assert.equal(weightedCache.set("other.inc", 1, { name: "other" }, 4), true);
assert.equal(weightedCache.get("include.inc", 1), undefined,
  "weighted cache should evict the least-recently-used file");
assert.equal(weightedCache.weight, 8);

assert.equal(weightedCache.get("main.pwn", 2), undefined,
  "source versions must invalidate stale cached candidates");
assert.equal(weightedCache.set("too-large.inc", 1, { name: "large" }, 11), false,
  "a source larger than the total budget must not be retained");
assert.equal(weightedCache.get("too-large.inc", 1), undefined);
weightedCache.clear();
assert.equal(weightedCache.size, 0);
assert.equal(weightedCache.weight, 0);
