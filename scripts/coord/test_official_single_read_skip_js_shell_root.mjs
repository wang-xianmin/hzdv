import assert from "node:assert/strict";
import { domainBrandTokens } from "../../agent/functions/lib/official-web-discover.js";
import { WebsearchBudget, runOfficialWebPath } from "../../agent/functions/lib/official-web-run.js";

// Registry seed domain resolved dynamically for the fixture.
const dom = "zhipuai.cn";
const ent = domainBrandTokens(dom)[0];
const rootUrl = "https://" + dom + "/";
const pricingUrl = "https://" + dom + "/pricing";

const shellHtml = "<html><head><title>app</title></head><body><script>boot()</script></body></html>";
const deepHtml = "<html><body><article>" + "model pricing price $3 tokens plan ".repeat(60) + "</article></body></html>";

const directPhaseUrls = [];
let inDirectPhase = false;
const fetchImpl = async (url) => {
  const u = String(url || "");
  if (u.includes("dns-query")) {
    return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
  }
  if (inDirectPhase) directPhaseUrls.push(u);
  const body = u === rootUrl ? shellHtml : deepHtml;
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
};

// Search results list the js_shell root FIRST, pricing second.
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => {
  inDirectPhase = true;
  return {
    ok: true,
    results: [
      { title: "Home", url: rootUrl, content: "home" },
      { title: "Pricing", url: pricingUrl, content: "plans pricing" },
    ],
    latencyMs: 0,
  };
};

// entitiesLeft=1 => cap 42. Discover bumps seed DoH(2)+probe DoH hit(2,
// still counted)+GET(1)=5; start at 36 so at direct-read time count=41 and
// fewer than MIN_DIRECT_READ (3) slots remain: the one
// remaining read must skip the known js_shell root and take the scored
// non-root pricing URL.
const runCtx = {
  message: ent + " 价格 定价",
  history: [],
  notes: [],
  budget: new WebsearchBudget(28000),
  uiLang: "zh",
  replyLang: "zh",
  fetchImpl,
  subrequestCount: 36,
  entitiesLeft: 1,
};
let out;
try {
  out = await runOfficialWebPath(
    {},
    { strategy: "official", entity: ent, official_domain: "", official_urls: [], queries: [ent + " overview", ent + " docs"] },
    runCtx
  );
} finally {
  delete globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
}
assert.ok(directPhaseUrls.length >= 1, "a direct read happened");
assert.ok(!directPhaseUrls.includes(rootUrl), "js_shell root skipped in direct phase: " + directPhaseUrls.join(","));
assert.ok(directPhaseUrls.includes(pricingUrl), "scored non-root pricing URL read: " + directPhaseUrls.join(","));
assert.ok(runCtx.notes.some((n) => String(n).includes("js_shell") || String(n).includes("官网域名定位")), "domain locked via seed");

console.log("test_official_single_read_skip_js_shell_root.mjs OK direct=" + directPhaseUrls.join(","));
