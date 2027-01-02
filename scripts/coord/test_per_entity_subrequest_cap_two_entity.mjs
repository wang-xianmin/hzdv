import assert from "node:assert/strict";
import {
  MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY,
  RESERVE_PER_DOWNSTREAM_ENTITY,
  entityOfficialSubrequestCap,
  entitySubrequestBudgetExhausted,
  bumpSubrequests,
} from "../../agent/functions/lib/official-subrequest.js";
import { WebsearchBudget } from "../../agent/functions/lib/official-web-run.js";
import { executeOfficialMulti } from "../../agent/functions/api/llm-websearch.js";

assert.equal(MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY, 42);
assert.equal(RESERVE_PER_DOWNSTREAM_ENTITY, 10);

// Cap formula: 42 - (entitiesLeft-1)*10, read from the shared runCtx only.
{
  const runCtx = { subrequestCount: 0, entitiesLeft: 2 };
  assert.equal(entityOfficialSubrequestCap(runCtx), 32);
  bumpSubrequests(runCtx, 32);
  assert.equal(entitySubrequestBudgetExhausted(runCtx), true);
  runCtx.entitiesLeft = 1;
  assert.equal(entityOfficialSubrequestCap(runCtx), 42);
  assert.equal(entitySubrequestBudgetExhausted(runCtx), false);
  bumpSubrequests(runCtx, 10);
  assert.equal(entitySubrequestBudgetExhausted(runCtx), true);
}

// Integration: bumps inside both entities must land on the ONE shared runCtx
// (spread-copy bug would leave runCtx.subrequestCount at 0).
const substantive = "<html><body><article>" + "model pricing price tokens plan ".repeat(60) + "</article></body></html>";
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
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => ({ ok: true, results: [], latencyMs: 0 });

const runCtx = {
  message: "pricing compare",
  history: [],
  notes: [],
  budget: new WebsearchBudget(28000),
  uiLang: "zh",
  replyLang: "zh",
  fetchImpl,
  subrequestCount: 0,
};
const webPlan = {
  strategy: "official_multi",
  plans: [
    { strategy: "official", entity: "Alpha", official_domain: "example.com", official_urls: [], queries: ["Alpha overview"] },
    { strategy: "official", entity: "Beta", official_domain: "example.net", official_urls: [], queries: ["Beta overview"] },
  ],
};
try {
  const out = await executeOfficialMulti({}, webPlan, runCtx, "zh", "zh");
  assert.ok(out, "multi returned");
} finally {
  delete globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
}
assert.ok(runCtx.subrequestCount >= 2, "shared count accumulated across entities, got " + runCtx.subrequestCount);
assert.equal(runCtx.entitiesLeft, 1, "entitiesLeft ends at last entity on shared runCtx");
assert.equal(runCtx.requireEntitiesLeft, true);

console.log("test_per_entity_subrequest_cap_two_entity.mjs OK count=" + runCtx.subrequestCount);
