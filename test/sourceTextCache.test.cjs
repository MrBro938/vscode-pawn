const assert = require("node:assert/strict");
const { SourceTextCache } = require("../out/server/sourceTextCache.js");

const cache = new SourceTextCache(10, 3);

assert.equal(cache.set("a.pwn", "1234"), true);
assert.equal(cache.set("b.pwn", "5678"), true);
assert.equal(cache.bytes, 8);

assert.equal(cache.get("a.pwn"), "1234", "get should promote an entry in the LRU");
cache.set("c.pwn", "abcd");
assert.equal(cache.get("b.pwn"), undefined, "least-recently-used text should be evicted");
assert.equal(cache.bytes, 8);

assert.equal(cache.set("unicode.inc", "РП"), true);
assert.equal(cache.get("a.pwn"), undefined, "byte accounting must include UTF-8 width");
assert.equal(cache.bytes, Buffer.byteLength("abcd", "utf8") + Buffer.byteLength("РП", "utf8"));

assert.equal(cache.set("too-large.pwn", "01234567890"), false,
  "a single source larger than the total budget must not be retained");
assert.equal(cache.get("too-large.pwn"), undefined);

cache.set("c.pwn", "x");
assert.equal(cache.bytes, Buffer.byteLength("x", "utf8") + Buffer.byteLength("РП", "utf8"),
  "replacing an entry must release the previous byte weight");

cache.clear();
assert.equal(cache.size, 0);
assert.equal(cache.bytes, 0);
console.log("Pawn source text cache tests passed.");
