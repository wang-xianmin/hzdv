import assert from "node:assert/strict";
import { loadLlmModels } from "../../agent/functions/lib/llm-models-store.js";
import {
  pickWebPlannerTarget,
  runWebResearchPlanner,
} from "../../agent/functions/lib/web-research-plan.js";
import { POLICY_MODEL_IDS } from "../../agent/functions/lib/model-policy.js";

let puts = 0;
const kv = {
  async get() {
    throw new Error("kv read fail");
  },
  async put() {
    puts += 1;
    throw new Error("kv put blocked");
  },
  async delete() {
    puts += 1;
  },
};

const models = await loadLlmModels(kv, {}, { readOnly: true });
assert.ok(models.models.length > 0);
assert.equal(puts, 0);

const emptyKv = {
  async get() {
    return null;
  },
  async put() {
    puts += 1;
  },
};
const m2 = await loadLlmModels(emptyKv, {}, { readOnly: true });
assert.equal(puts, 0);
assert.ok(m2.models.length > 0);

const target = await pickWebPlannerTarget(
  { TAVILY_API_KEY: "x" },
  emptyKv
);
assert.ok(target === null || target.modelId);

const freeOnly = POLICY_MODEL_IDS.free.map((id, i) => ({
  modelId: id,
  baseUrl: "https://example.com/v1",
  apiKeyEnv: "SILICONFLOW_API_KEY",
  enabled: true,
  tier: 2,
  order: i,
}));
const tFree = await pickWebPlannerTarget(
  { SILICONFLOW_API_KEY: "k" },
  {
    async get() {
      return JSON.stringify({
        models: freeOnly,
        updatedAt: Date.now(),
        t1m: true,
      });
    },
  }
);
assert.equal(tFree, null);

const planner = await runWebResearchPlanner(
  { OFFICIAL_WEB_PLANNER: "1" },
  { message: "OpenRouter pricing", uiLang: "en", systemSettings: { plannerEnabled: 0 } }
);
assert.equal(planner.ok, false);
assert.equal(planner.fallback, true);

console.log("test_web_kv_planner_zero.mjs OK");