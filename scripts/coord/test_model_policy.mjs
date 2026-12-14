import assert from "node:assert/strict";
import {
  isTransientRateLimit,
  isQuotaError,
  suggestedCooldownMs,
} from "../../agent/functions/lib/model-health.js";
import {
  isBusinessHours,
  effectiveEnabled,
  pickModelQueue,
  rotatePriorityIds,
  businessRotationOffset,
  POLICY_MODEL_IDS,
  buildCooldownEntry,
  backgroundBudgetReservedHint,
} from "../../agent/functions/lib/model-policy.js";

function shanghaiTime(y, mo, d, h, mi) {
  const utc = Date.UTC(y, mo - 1, d, h - 8, mi, 0);
  return utc;
}

assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 8, 59)), false);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 9, 0)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 11, 59)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 12, 0)), false);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 14, 0)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 17, 59)), true);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 14, 18, 0)), false);
assert.equal(isBusinessHours(shanghaiTime(2026, 12, 13, 10, 0)), false);

assert.equal(
  rotatePriorityIds(["a", "b", "c", "d"], 1).join(","),
  "b,c,d,a"
);

const models = [
  { modelId: "deepseek-flash", enabled: true, tier: 2 },
  { modelId: "qwen3.8-flash", enabled: true, tier: 2 },
  { modelId: "minimax-m3.1-flash", enabled: true, tier: 2 },
  { modelId: "gemini-3-flash-preview", enabled: true, tier: 2 },
  { modelId: "gemma-4-26b-a4b-it", enabled: true, tier: 1 },
];

const biz = shanghaiTime(2026, 12, 15, 10, 0);
const planner = pickModelQueue({ models, task: "planner", now: biz });
assert.equal(planner.queue[0].modelId, "deepseek-flash");
assert.equal(planner.queue[1].modelId, "qwen3.8-flash");
assert.equal(planner.queue[2].modelId, "minimax-m3.1-flash");
assert.equal(planner.queue.length, 3);
assert(!planner.queue.some((m) => POLICY_MODEL_IDS.free.includes(m.modelId)));

const offPlanner = pickModelQueue({
  models,
  task: "planner",
  now: shanghaiTime(2026, 12, 15, 20, 0),
});
assert.equal(offPlanner.queue[0].modelId, "qwen3.8-flash");

assert.equal(
  rotatePriorityIds(["deepseek-flash", "qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"], 1)[0],
  "qwen3.8-flash"
);
const chatRot = pickModelQueue({ models, task: "chat", now: biz });
assert(chatRot.business === true);
assert(chatRot.meta.orderedIds.length === 4);

const vision = pickModelQueue({
  models,
  task: "chat",
  now: biz,
  preferVision: true,
  emergencyFallback: true,
  runtime: Object.fromEntries(
    ["deepseek-flash", "qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"].map(
      (id) => [id, { cooldown_until: biz + 999999 }]
    )
  ),
});
assert.equal(vision.queue.length, 0);
assert.equal(vision.emergencyFree, false);
assert(
  !vision.queue.some((m) =>
    ["gemma-4-26b-a4b-it", "nvidia/nemotron-3-ultra-550b-a55b:free"].includes(
      m.modelId
    )
  ),
  "vision: no free models in queue"
);

const cooled = pickModelQueue({
  models,
  task: "chat",
  now: biz,
  runtime: { "deepseek-flash": { cooldown_until: biz + 60000 } },
});
assert.equal(cooled.queue[0].modelId !== "deepseek-flash", true);

assert(
  isTransientRateLimit({ status: 429, error: "rate limited" })
);
assert(
  !isQuotaError({ status: 429, error: "rate limited" }) ||
    isTransientRateLimit({ status: 429, error: "rate limited" })
);

const cd = buildCooldownEntry({ status: 429, error: "rate limited" }, null, biz);
assert(cd.cooldown_until > biz);

const hint = backgroundBudgetReservedHint();
assert.equal(hint.enforced, false);

console.log("test_model_policy.mjs OK");