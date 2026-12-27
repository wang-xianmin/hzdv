import assert from "node:assert/strict";
import {
  buildOfficialSearchQueries,
  recencyQueryLooksGeneric,
} from "../../agent/functions/lib/official-web-recency.js";
import { WebsearchBudget, runOfficialWebPath } from "../../agent/functions/lib/official-web-run.js";

const authPlan = {
  strategy: "official",
  official_domain: "example.test",
  entity: "Acme",
  queries: ["Acme pricing API documentation", "Acme rate limits FAQ"],
};
const authMsg = "某系列当前旗舰型号是哪一款";
const qs = buildOfficialSearchQueries(authPlan, authMsg);
assert.equal(qs.length, 2);
assert.ok(recencyQueryLooksGeneric(qs[1]));
assert.ok(!recencyQueryLooksGeneric(qs[0]));

const docQs = buildOfficialSearchQueries(
  { entity: "Acme", queries: ["pricing", "docs"] },
  "API 定价多少"
);
assert.equal(docQs.length, 2);
assert.equal(docQs[0], "pricing");
assert.equal(docQs[1], "docs");

const calls = [];
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async (_e, q) => {
  calls.push(String(q));
  return { ok: true, query: q, results: [], latencyMs: 1 };
};

const budget = new WebsearchBudget(60000);
await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    entity: "Acme",
    queries: authPlan.queries,
    official_urls: [],
  },
  {
    budget,
    notes: [],
    uiLang: "zh",
    message: authMsg,
    fetchImpl: async () => ({ ok: false }),
  }
);
assert.equal(calls.length, 2);
assert.ok(calls.some((q) => recencyQueryLooksGeneric(q)));

delete globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;

console.log("test_official_recency_query.mjs OK");