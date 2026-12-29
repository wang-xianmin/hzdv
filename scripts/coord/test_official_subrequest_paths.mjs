import assert from "node:assert/strict";
import { validatePublicHostname } from "../../agent/functions/lib/official-web-guard.js";
import { fetchOfficialPage } from "../../agent/functions/lib/official-web-fetch.js";
import { shouldSuppressT2AfterOfficial } from "../../agent/functions/api/llm-websearch.js";

const ctx = { subrequestCount: 0 };
const mockFetch = async (url) => {
  if (String(url).includes("dns-query")) {
    return {
      ok: true,
      json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }),
    };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => new TextEncoder().encode("<html><body>x</body></html>").buffer,
  };
};

await validatePublicHostname("example.com", {
  fetchImpl: mockFetch,
  timeoutMs: 2000,
  subrequestCtx: ctx,
});
assert.equal(ctx.subrequestCount, 2, "DoH A+AAAA");

const n0 = ctx.subrequestCount;
await fetchOfficialPage("https://example.com/", "example.com", {
  fetchImpl: mockFetch,
  deadlineMs: Date.now() + 5000,
  subrequestCtx: ctx,
});
assert.ok(ctx.subrequestCount > n0, "fetch bumps network ops");
assert.ok(ctx.subrequestCount >= 3, "initial DoH + GET at least");

const runCtx = { officialAttempted: true, officialMaterialInsufficient: true };
const payload = { success: true, skipped: "search_failed", webSearch: { error: "net" } };
assert.ok(shouldSuppressT2AfterOfficial(runCtx, payload), "no T2 after official insufficient + tavily fail");

const runCtx2 = { officialAttempted: true, officialMaterialInsufficient: false };
const payload2 = {
  success: true,
  skipped: "search_failed",
  webSearch: { error: "too many subrequests" },
};
assert.ok(shouldSuppressT2AfterOfficial(runCtx2, payload2), "no T2 on subrequest exhaustion msg");

console.log("test_official_subrequest_paths.mjs OK");
