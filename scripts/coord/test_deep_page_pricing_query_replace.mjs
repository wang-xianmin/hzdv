import assert from "node:assert/strict";
import { replaceOfficialQueryWithPricing } from "../../agent/functions/lib/official-web-recency.js";
import { WebsearchBudget, runOfficialWebPath } from "../../agent/functions/lib/official-web-run.js";

const PRICING_RE = /定价|价格|pricing|计费|token/i;

// Unit: replacement stays within the 2 official-search slots, never appends a 3rd.
{
  const out = replaceOfficialQueryWithPricing(["overview q one", "docs q two"], "Acme");
  assert.equal(out.length, 2);
  assert.equal(out[0], "overview q one");
  assert.ok(PRICING_RE.test(out[1]), "second slot replaced with pricing query: " + out[1]);
  assert.ok(!out.slice(0, 1).some((q) => PRICING_RE.test(q)));
}
{
  const out = replaceOfficialQueryWithPricing(["only one"], "Acme");
  assert.equal(out.length, 1);
  assert.ok(PRICING_RE.test(out[0]));
}
{
  const out = replaceOfficialQueryWithPricing([], "Acme");
  assert.equal(out.length, 1);
  assert.ok(PRICING_RE.test(out[0]));
}
{
  // Already pricing-flavoured: untouched.
  const out = replaceOfficialQueryWithPricing(["Acme pricing plans", "docs"], "Acme");
  assert.deepEqual(out, ["Acme pricing plans", "docs"]);
}

// Integration: runOfficialWebPath issues at most 2 site-search Tavily calls
// and one of them is the pricing replacement.
const substantive = "<html><body><article>" + "model pricing price $2 tokens plan ".repeat(60) + "</article></body></html>";
const fetchImpl = async (url) => {
  const u = String(url || "");
  if (u.includes("dns-query")) {
    return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => new TextEncoder().encode(substantive).buffer,
  };
};
const seenQueries = [];
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async (_env, q) => {
  seenQueries.push(String(q || ""));
  return { ok: true, results: [{ title: "Pricing", url: "https://example.com/pricing", content: "plans and prices" }], latencyMs: 0 };
};
const runCtx = {
  message: "Acme 价格 定价是多少",
  history: [],
  notes: [],
  budget: new WebsearchBudget(28000),
  uiLang: "zh",
  replyLang: "zh",
  fetchImpl,
  subrequestCount: 0,
};
let out;
try {
  out = await runOfficialWebPath(
    {},
    { strategy: "official", entity: "Acme", official_domain: "example.com", official_urls: [], queries: ["Acme overview", "Acme docs"] },
    runCtx
  );
} finally {
  delete globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
}
assert.ok(seenQueries.length >= 1 && seenQueries.length <= 2, "at most 2 site-search queries, got " + seenQueries.length);
assert.ok(seenQueries.some((q) => PRICING_RE.test(q)), "one pricing replacement query issued: " + seenQueries.join(" | "));
assert.equal(out.ok, true, "official path completes");

console.log("test_deep_page_pricing_query_replace.mjs OK queries=" + seenQueries.length);
