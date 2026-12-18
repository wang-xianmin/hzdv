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
} from "../../agent/functions/lib/model-policy.js";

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
assert.equal(planner.queue[0].modelId, "minimax-m3.1-flash");
assert.equal(planner.queue[1].modelId, "deepseek-flash");
assert.equal(planner.queue[2].modelId, "qwen3.8-flash");
assert(!planner.queue.some((m) => POLICY_MODEL_IDS.free.includes(m.modelId)));

const offPlanner = pickModelQueue({
  models,
  task: "planner",
  now: shanghaiTime(2026, 12, 15, 20, 0),
});
assert.equal(offPlanner.queue[0].modelId, "minimax-m3.1-flash");
assert.equal(offPlanner.queue[1].modelId, "qwen3.8-flash");

const chatBiz = pickModelQueue({ models, task: "chat", now: biz });
assert.deepEqual(chatBiz.meta.orderedIds, POLICY_MODEL_IDS.chatBusiness);

const chatOff = pickModelQueue({
  models,
  task: "chat",
  now: shanghaiTime(2026, 12, 15, 20, 0),
});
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

assert.equal(backgroundBudgetReservedHint().enforced, false);

const mixQueue = [
  { target: { tier: 1, modelId: "t1" }, via: "t1" },
  { target: { tier: 2, modelId: "qwen3.8-flash" }, via: "t2" },
  { target: { tier: 2, modelId: "deepseek-flash" }, via: "t2" },
  { target: { tier: 3, modelId: "t3" }, via: "t3" },
];
const chatPick = pickModelQueue({ models, task: "chat", now: biz });
const reordered = reorderMixedQueueByPolicy(mixQueue, chatPick.queue);
assert.equal(reordered[0].target.modelId, "t1");
assert.equal(reordered[1].target.modelId, "deepseek-flash");
assert.equal(reordered[2].target.modelId, "qwen3.8-flash");
assert.equal(reordered[3].target.modelId, "t3");

console.log("test_model_policy.mjs OK");