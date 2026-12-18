import assert from "node:assert/strict";
import {
  attemptBudgetMs,
  createRoundDeadline,
  FIRST_ATTEMPT_BUDGET_MAX_MS,
  ATTEMPT_BUDGET_MAX_MS,
  resolvePerAttemptBudgetCap,
} from "../../agent/functions/lib/llm-round-deadline.js";

const d60 = createRoundDeadline(60000, Date.now());
assert.equal(attemptBudgetMs(d60, 4, { isFirst: true }), 30000);
assert.equal(attemptBudgetMs(d60, 4, {}), 15000);

const d60half = createRoundDeadline(60000, Date.now());
assert.equal(attemptBudgetMs(d60half, 2, { isFirst: true }), 30000);
assert.equal(attemptBudgetMs(d60half, 2, {}), 15000);

const dOne = createRoundDeadline(60000, Date.now());
assert.equal(attemptBudgetMs(dOne, 1, {}), 30000);

const slow = { modelId: "x", attemptTimeoutMs: 25000 };
const capModel = resolvePerAttemptBudgetCap(d60, 4, slow, { isFirst: true });
assert.equal(capModel, 25000);

console.log("test_attempt_budget.mjs OK");