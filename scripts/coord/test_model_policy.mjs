import assert from "node:assert/strict";
import {
  isTransientRateLimit,
  isQuotaError,
} from "../../agent/functions/lib/model-health.js";
import {
  isBusinessHours,
  pickModelQueue,
  POLICY_MODEL_IDS,
  buildCooldownEntry,
  backgroundBudgetReservedHint,
  reorderMixedQueueByPolicy,
  filterQueueByCooldown,
  appendEmergencyFreeToQueue,
  applyPlannerModelPolicy,
  shouldAppendEmergencyFree,
} from "../../agent/functions/lib/model-policy.js";
import { identOf } from "../../agent/functions/lib/tier2-preference.js";
import { readTier2WithdrawnIds } from "../../agent/functions/lib/tier2-preference.js";

const LEGACY_PREF_KV = "hzdv:llm_tier2_pref_v1";

function shanghaiTime(y, mo, d, h, mi) {
  return Date.UTC(y, mo - 1, d, h - 8, mi, 0);
}

assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 8, 59)), false);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 9, 0)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 12, 0)), false);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 14, 0)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 18, 0)), false);

const models = [
  { modelId: "deepseek-flash", enabled: true, tier: 2 },
  { modelId: "qwen3.8-flash", enabled: true, tier: 2 },
  { modelId: "minimax-m3.1-flash", enabled: true, tier: 2 },
  { modelId: "gemini-3-flash-preview", enabled: true, tier: 2 },
  { modelId: "gemma-4-26b-a4b-it", enabled: true, tier: 1 },
];

const biz = shanghaiTime(2026, 12, 15, 10, 0);

const planner = pickModelQueue({ models, task: "planner", now: biz });
assert.equal(planner.queue[0].modelId, "qwen3.8-flash");
assert.equal(planner.queue[1].modelId, "minimax-m3.1-flash");
assert.equal(planner.queue[2].modelId, "gemini-3-flash-preview");
assert.equal(planner.queue[3].modelId, "deepseek-flash");
assert(!planner.queue.some((m) => POLICY_MODEL_IDS.free.includes(m.modelId)));

const offPlanner = pickModelQueue({
  models,
  task: "planner",
  now: shanghaiTime(2026, 12, 15, 20, 0),
});
assert.equal(offPlanner.queue[0].modelId, "deepseek-flash");
assert.equal(offPlanner.queue[1].modelId, "qwen3.8-flash");
assert.equal(offPlanner.queue[2].modelId, "minimax-m3.1-flash");
assert.equal(offPlanner.queue[3].modelId, "gemini-3-flash-preview");

const chatBiz = pickModelQueue({ models, task: "chat", now: biz });
assert.equal(chatBiz.queue[0].modelId, "qwen3.8-flash");
assert.deepEqual(chatBiz.meta.orderedIds, POLICY_MODEL_IDS.chatBusiness);

const chatOff = pickModelQueue({
  models,
  task: "chat",
  now: shanghaiTime(2026, 12, 15, 20, 0),
});
assert.equal(chatOff.queue[0].modelId, "deepseek-flash");
assert.deepEqual(chatOff.meta.orderedIds, POLICY_MODEL_IDS.chatOffHours);

const vision = pickModelQueue({
  models,
  task: "chat",
  now: biz,
  preferVision: true,
  emergencyFallback: true,
  runtime: Object.fromEntries(
    [
      "deepseek-flash",
      "qwen3.8-flash",
      "minimax-m3.1-flash",
      "gemini-3-flash-preview",
    ].map((id) => [id, { cooldown_until: biz + 999999 }])
  ),
});
assert.equal(vision.queue.length, 0);
assert.equal(vision.emergencyFree, false);

const cooled = pickModelQueue({
  models,
  task: "chat",
  now: biz,
  runtime: { "deepseek-flash": { cooldown_until: biz + 60000 } },
});
assert.notEqual(cooled.queue[0].modelId, "deepseek-flash");

assert(isTransientRateLimit({ status: 429, error: "rate limited" }));

const cd = buildCooldownEntry({ status: 429, error: "rate limited" }, null, biz);
assert(cd.cooldown_until > biz);

assert.equal(backgroundBudgetReservedHint().enforced, true);
assert.equal(backgroundBudgetReservedHint().defaultPercent, 5);
assert.equal(backgroundBudgetReservedHint().reservedPercentMin, 3);
assert.equal(backgroundBudgetReservedHint().reservedPercentMax, 5);

const mixQueue = [
  { target: { tier: 1, modelId: "t1" }, via: "t1" },
  { target: { tier: 2, modelId: "qwen3.8-flash" }, via: "t2" },
  { target: { tier: 2, modelId: "deepseek-flash" }, via: "t2" },
  { target: { tier: 3, modelId: "t3" }, via: "t3" },
];
const chatPick = pickModelQueue({ models, task: "chat", now: biz });
const reordered = reorderMixedQueueByPolicy(mixQueue, chatPick.queue);
assert.equal(reordered[0].target.modelId, "t1");
assert.equal(reordered[1].target.modelId, "qwen3.8-flash");
assert.equal(reordered[2].target.modelId, "deepseek-flash");
assert.equal(reordered[3].target.modelId, "t3");

const hotQueue = [
  { target: { tier: 2, modelId: "deepseek-flash", enabled: true }, via: "t2" },
  { target: { tier: 2, modelId: "qwen3.8-flash", enabled: true }, via: "t2" },
];
const coolRt = { "deepseek-flash": { cooldown_until: biz + 60000 } };
const filtered = filterQueueByCooldown(hotQueue, coolRt, biz);
assert.equal(filtered.length, 1);
assert.equal(filtered[0].target.modelId, "qwen3.8-flash");

const modelsWithFree = models.concat([
  {
    modelId: POLICY_MODEL_IDS.free[1],
    enabled: true,
    tier: 2,
  },
]);
const paidIds = POLICY_MODEL_IDS.chatBusiness;
const allPaidCooled = pickModelQueue({
  models: modelsWithFree,
  task: "chat",
  now: biz,
  runtime: Object.fromEntries(
    paidIds.map((id) => [id, { cooldown_until: biz + 999999 }])
  ),
});
assert.equal(allPaidCooled.emergencyFree, true);
const appended = appendEmergencyFreeToQueue([], allPaidCooled);
assert.equal(appended.length, 1);
assert.equal(identOf(appended[0]), POLICY_MODEL_IDS.free[1]);
assert.equal(appended[0].via, "auto→emergency_free");

const tier1Only = [
  { target: { tier: 1, modelId: "small-t1", enabled: true }, via: "t1" },
];
assert.equal(shouldAppendEmergencyFree(tier1Only, allPaidCooled, false), false);

assert.equal(shouldAppendEmergencyFree([], allPaidCooled, false), true);
assert.equal(shouldAppendEmergencyFree([], allPaidCooled, true), false);

const tier2OnlyCooled = [
  { target: { tier: 2, modelId: "deepseek-flash", enabled: true }, via: "t2" },
];
const tier2FilteredEmpty = filterQueueByCooldown(tier2OnlyCooled, coolRt, biz);
assert.equal(tier2FilteredEmpty.length, 0);
assert.equal(shouldAppendEmergencyFree(tier2FilteredEmpty, allPaidCooled, false), true);

const bothCooled = [
  { target: { tier: 1, modelId: "small-t1", enabled: true }, via: "t1" },
  { target: { tier: 2, modelId: "deepseek-flash", enabled: true }, via: "t2" },
];
const allColdRt = {
  "small-t1": { cooldown_until: Date.now() + 3600_000 },
  "deepseek-flash": { cooldown_until: Date.now() + 3600_000 },
};
const afterAllCold = filterQueueByCooldown(bothCooled, allColdRt, Date.now());
assert.equal(afterAllCold.length, 0);
assert.equal(shouldAppendEmergencyFree(afterAllCold, allPaidCooled, false), true);

const planEmpty = await applyPlannerModelPolicy(
  { async get() { return null; } },
  []
);
assert.equal(planEmpty.length, 0);

const futureCd = Date.now() + 3600_000;
const planAllCold = await applyPlannerModelPolicy(
  {
    async get(_k, type) {
      if (type === "json") return { cooldown_until: futureCd };
      return null;
    },
  },
  [
    { modelId: "minimax-m3.1-flash", enabled: true, tier: 2 },
    { modelId: "deepseek-flash", enabled: true, tier: 2 },
  ]
);
assert.equal(planAllCold.length, 0);

const legacyKv = {
  store: {
    [LEGACY_PREF_KV]: JSON.stringify({
      modelId: "old-pointer",
      withdrawnIds: ["m-legacy"],
    }),
  },
  async get(k) {
    return this.store[k] || null;
  },
  async put(k, v) {
    this.store[k] = v;
  },
  async delete(k) {
    delete this.store[k];
  },
};
const withdrawn = await readTier2WithdrawnIds(legacyKv);
assert.ok(withdrawn.has("m-legacy"));
assert.equal(legacyKv.store[LEGACY_PREF_KV], undefined);

const purgeOnlyKv = {
  store: {
    [LEGACY_PREF_KV]: JSON.stringify({ modelId: "x", withdrawnIds: [] }),
  },
  async get(k) {
    return this.store[k] || null;
  },
  async put(k, v) {
    this.store[k] = v;
  },
  async delete(k) {
    delete this.store[k];
  },
};
await readTier2WithdrawnIds(purgeOnlyKv);
assert.equal(purgeOnlyKv.store[LEGACY_PREF_KV], undefined);

console.log("test_model_policy.mjs OK");