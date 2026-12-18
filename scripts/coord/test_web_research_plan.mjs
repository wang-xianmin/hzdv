import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateWebResearchPlan,
  isTier2WebResearchEnabled,
  PLANNER_TIMEOUT_MS,
} from "../../agent/functions/lib/web-research-plan.js";
import { WEBSEARCH_TOTAL_MS } from "../../agent/functions/api/llm-websearch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

assert.ok(PLANNER_TIMEOUT_MS <= 8000);
assert.ok(WEBSEARCH_TOTAL_MS >= 25000 && WEBSEARCH_TOTAL_MS <= 30000);

const g = validateWebResearchPlan(
  {
    strategy: "general",
    entity: "news",
    queries: ["a", "b"],
    reason: "news",
  },
  ""
);
assert.equal(g.ok, true);

const o = validateWebResearchPlan(
  {
    strategy: "official",
    entity: "OpenRouter",
    official_domain: "openrouter.ai",
    official_urls: ["https://openrouter.ai/docs"],
    queries: ["pricing", "models"],
    reason: "vendor docs",
  },
  ""
);
assert.equal(o.ok, true);
assert.ok(o.plan.queries.length >= 2);

const ctrl = validateWebResearchPlan(
  {
    strategy: "official",
    entity: "X\u0007Y",
    official_domain: "127.0.0.1",
    official_urls: [
      "https://evil.com/x",
      "https://openrouter.ai/docs",
      "http://openrouter.ai/bad",
    ],
    queries: ["a", "b", "c", "d"],
    reason: "x".repeat(80),
  },
  "openrouter.ai"
);
assert.equal(ctrl.ok, true);
assert.equal(ctrl.plan.official_domain, "");
assert.ok(ctrl.plan.queries.length <= 3);
assert.ok(ctrl.plan.queries.every((q) => q.length <= 200));
assert.ok(ctrl.plan.reason.length <= 40);
assert.ok(ctrl.plan.official_urls.length <= 1);
assert.ok(!ctrl.plan.official_urls.some((u) => u.includes("evil.com")));

assert.equal(isTier2WebResearchEnabled({}), true);
assert.equal(isTier2WebResearchEnabled({ OFFICIAL_WEB_PLANNER: "0" }), false);

const planSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/web-research-plan.js"),
  "utf8"
);
assert.ok(!planSrc.includes("plannerEnabled"));

console.log("test_web_research_plan.mjs OK");