import assert from "node:assert/strict";
import {
  validateWebResearchPlan,
  isOfficialWebPlannerEnabled,
} from "../../agent/functions/lib/web-research-plan.js";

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
assert.equal(g.plan.strategy, "general");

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
assert.equal(o.plan.official_urls.length, 1);

const bad = validateWebResearchPlan({ strategy: "weird" }, "");
assert.equal(bad.ok, false);

assert.equal(isOfficialWebPlannerEnabled({}), true);
assert.equal(isOfficialWebPlannerEnabled({ OFFICIAL_WEB_PLANNER: "0" }), false);

console.log("test_web_research_plan.mjs OK");