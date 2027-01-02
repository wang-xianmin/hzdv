import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePublicHostname } from "../../agent/functions/lib/official-web-guard.js";

// No module-level cross-request cache may exist.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const guardSrc = fs.readFileSync(path.join(root, "agent/functions/lib/official-web-guard.js"), "utf8");
assert.ok(!guardSrc.includes("dohOkCacheByFetcher"), "module WeakMap removed");
assert.ok(!guardSrc.includes("new WeakMap"), "no WeakMap cache");
assert.ok(guardSrc.includes("__dohOkByHost"), "per-request cache hung on ctx");

let dnsCalls = 0;
const fetchImpl = async (url) => {
  if (String(url).includes("dns-query")) {
    dnsCalls += 1;
    return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
  }
  return { ok: false };
};

// Request A: first validate does A+AAAA (2 network, 2 counted).
const reqA = { subrequestCount: 0 };
const a1 = await validatePublicHostname("example.com", { fetchImpl, timeoutMs: 2000, subrequestCtx: reqA });
assert.equal(a1.ok, true);
assert.equal(dnsCalls, 2);
assert.equal(reqA.subrequestCount, 2);
assert.ok(reqA.__dohOkByHost instanceof Map, "cache lives on request ctx A");

// Same request, same host: cache hit saves network but keeps counting.
const a2 = await validatePublicHostname("example.com", { fetchImpl, timeoutMs: 2000, subrequestCtx: reqA });
assert.equal(a2.ok, true);
assert.equal(a2.cached, true);
assert.equal(dnsCalls, 2, "hit makes no new DoH network queries");
assert.equal(reqA.subrequestCount, 4, "hit still counts A+AAAA equivalent");

// Request B (fresh ctx, same fetchImpl): must NOT reuse request A's cache.
const reqB = { subrequestCount: 0 };
const b1 = await validatePublicHostname("example.com", { fetchImpl, timeoutMs: 2000, subrequestCtx: reqB });
assert.equal(b1.ok, true);
assert.equal(b1.cached, undefined);
assert.equal(dnsCalls, 4, "cross-request reuse would keep dnsCalls=2");
assert.equal(reqB.subrequestCount, 2);
assert.ok(reqB.__dohOkByHost !== reqA.__dohOkByHost, "separate Maps per request");

// Hit must not bypass the private-IP check: a poisoned cached answer rejects.
reqA.__dohOkByHost.set("example.com", { answers: [{ type: 1, data: "10.0.0.1" }] });
const a3 = await validatePublicHostname("example.com", { fetchImpl, timeoutMs: 2000, subrequestCtx: reqA });
assert.equal(a3.ok, false);
assert.equal(a3.error, "private_dns");
assert.equal(dnsCalls, 4, "private check ran on cached answers without network");
assert.equal(reqA.subrequestCount, 4, "rejected hit does not consume counting");

// Public cached answers still pass the re-check and count.
reqB.__dohOkByHost.set("example.org", { answers: [{ type: 1, data: "93.184.216.34" }] });
const b2 = await validatePublicHostname("example.org", { fetchImpl, timeoutMs: 2000, subrequestCtx: reqB });
assert.equal(b2.ok, true);
assert.equal(dnsCalls, 4);
assert.equal(reqB.subrequestCount, 4);

console.log("test_official_doh_per_request_cache.mjs OK dnsCalls=" + dnsCalls);
