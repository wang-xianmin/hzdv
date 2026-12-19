import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  PLANNER_ROLLOUT_DEFAULT_PERCENT,
  resolvePlannerRolloutPercent,
  plannerCanaryBucket,
  plannerCanarySelected,
  plannerEnabled,
} from "../../agent/functions/lib/turn-plan.js";
import { sanitizeIncoming } from "../../functions/api/user-settings.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(PLANNER_ROLLOUT_DEFAULT_PERCENT === 5);
assert(resolvePlannerRolloutPercent({}, {}) === 5);
assert(resolvePlannerRolloutPercent({}, { plannerRolloutPercent: 10 }) === 10);
assert(resolvePlannerRolloutPercent({}, { plannerRolloutPercent: -3 }) === 0);
assert(resolvePlannerRolloutPercent({}, { plannerRolloutPercent: 150 }) === 100);
assert(resolvePlannerRolloutPercent({}, { plannerRolloutPercent: 7.9 }) === 7);
assert(
  resolvePlannerRolloutPercent(
    { PLANNER_CANARY_PERCENT: "7" },
    { plannerRolloutPercent: 10 }
  ) === 7
);
assert(
  resolvePlannerRolloutPercent({ PLANNER_CANARY_PERCENT: "0" }, { plannerRolloutPercent: 10 }) ===
    0
);
assert(resolvePlannerRolloutPercent({ PLANNER_CANARY_PERCENT: "abc" }, {}) === 0);
assert(resolvePlannerRolloutPercent({}, { plannerRolloutPercent: undefined }) === 5);

const k1 = "a|b|c";
const b1 = plannerCanaryBucket(k1);
assert(b1 === plannerCanaryBucket(k1));
assert(b1 >= 0 && b1 <= 9999);
assert(plannerCanaryBucket("x") !== plannerCanaryBucket("y") || "x" === "y");

assert(!plannerCanarySelected({ body: { planner: 0 }, message: "m" }));
assert(!plannerCanarySelected({ body: {}, message: "m" }));
assert(
  plannerCanarySelected({
    env: { PLANNER_CANARY_PERCENT: "100" },
    body: { planner: 1 },
    phone: "1",
    message: "hi",
    systemSettings: {},
  })
);

let hits0 = 0;
for (let i = 0; i < 1000; i++) {
  if (
    plannerCanarySelected({
      env: { PLANNER_CANARY_PERCENT: "0" },
      body: { planner: 1, message_id: String(i) },
      phone: "p",
      message: "m",
      systemSettings: {},
    })
  )
    hits0++;
}
assert(hits0 === 0);

let hits100 = 0;
for (let i = 0; i < 100; i++) {
  if (
    plannerCanarySelected({
      env: { PLANNER_CANARY_PERCENT: "100" },
      body: { planner: 1, message_id: String(i) },
      phone: "p",
      message: "m",
      systemSettings: {},
    })
  )
    hits100++;
}
assert(hits100 === 100);

let hits5 = 0;
for (let i = 0; i < 10000; i++) {
  if (
    plannerCanarySelected({
      body: { planner: 1, message_id: String(i) },
      phone: "13800000000",
      message: "test",
      systemSettings: { plannerRolloutPercent: 5 },
    })
  )
    hits5++;
}
assert(hits5 >= 350 && hits5 <= 650, "5% distribution got " + hits5);

const stable = plannerCanarySelected({
  body: { planner: 1, message_id: "42" },
  phone: "p",
  message: "same",
  systemSettings: { plannerRolloutPercent: 5 },
});
assert(
  stable ===
    plannerCanarySelected({
      body: { planner: 1, message_id: "42" },
      phone: "p",
      message: "same",
      systemSettings: { plannerRolloutPercent: 5 },
    })
);

assert(
  plannerEnabled({ planner: 1, systemSettings: { plannerEnabled: 1 } }) === true
);
assert(
  plannerEnabled({
    planner: 1,
    systemSettings: { plannerEnabled: 1, plannerRolloutPercent: 0 },
  }) === true
);

assert(sanitizeIncoming({ plannerRolloutPercent: 5 }).plannerRolloutPercent === 5);
assert(sanitizeIncoming({ plannerRolloutPercent: -1 }).plannerRolloutPercent === 0);
assert(sanitizeIncoming({ plannerRolloutPercent: 150 }).plannerRolloutPercent === 100);
assert(sanitizeIncoming({ plannerEnabled: 2 }).plannerEnabled === 1);

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const ai = readFileSync(join(root, "agent/public/ai-assist.js"), "utf8");
assert(/planner:\s*1/.test(ai), "ai-assist sends planner:1");
assert(!/planner:\s*plannerEnabledSettings/.test(ai));
assert(/if\s*\(\s*ij\.plan\s*&&\s*ij\.fallback\s*!==\s*true\s*\)/.test(ai));
assert(
  !/plannerEnabledSettings\(\)\s*&&\s*ij\.plan/.test(ai),
  "no plannerEnabledSettings gate before ij.plan"
);

const modal = readFileSync(join(root, "lib/user/system-settings-modal.js"), "utf8");
assert(modal.includes("plannerRolloutPercent"));

const us = readFileSync(join(root, "functions/api/user-settings.js"), "utf8");
assert(us.includes("plannerRolloutPercent"));

const html = readFileSync(join(root, "index.html"), "utf8");
assert(html.includes("ai-assist.js?v=20261219webhistory"));
assert(html.includes("system-settings-modal.js?v=20261218p2canary"));

console.log("test_planner_rollout.mjs OK");

