import assert from "node:assert/strict";
import {
  validateWebResearchPlan,
  isOfficialWebPlannerEnabled,
  PLANNER_TIMEOUT_MS,
} from "../../agent/functions/lib/web-research-plan.js";
import { WEBSEARCH_TOTAL_MS } from "../../agent/functions/api/llm-websearch.js";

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

assert.equal(isOfficialWebPlannerEnabled({}), true);
assert.equal(isOfficialWebPlannerEnabled({ OFFICIAL_WEB_PLANNER: "0" }), false);

console.log("test_web_research_plan.mjs OK");