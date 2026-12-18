import {
  STREAM_GENERATE_BUDGET_MS,
  attemptBudgetMs,
  createRoundDeadline,
  resolveGenerateBudgetMs,
} from "../../agent/functions/lib/llm-round-deadline.js";

const bodyWeb = { webProvided: true };
const bodyPlain = {};

if (resolveGenerateBudgetMs(bodyWeb, false, true) !== STREAM_GENERATE_BUDGET_MS) {
  throw new Error("stream direct budget");
}
if (resolveGenerateBudgetMs(bodyWeb, false, false) !== 22000) {
  throw new Error("sync web budget");
}
if (resolveGenerateBudgetMs(bodyPlain, false, false) !== 45000) {
  throw new Error("sync plain budget");
}
if (resolveGenerateBudgetMs(bodyPlain, true, true) !== 95000) {
  throw new Error("proxy stream budget");
}
if (resolveGenerateBudgetMs(bodyWeb, true, false) !== 90000) {
  throw new Error("proxy sync web budget");
}

/** 固定剩余毫秒，避免 createRoundDeadline + Date.now() 间隙导致 off-by-1 */
function fakeDeadline(remainingMs) {
  return { remainingMs: () => remainingMs };
}

// FIX23 协同：60s、4 候选 → 首候选 30s，均分 15s
const capFirst = attemptBudgetMs(fakeDeadline(60000), 4, { isFirst: true });
if (capFirst !== 30000) {
  throw new Error("60s/4 first expected 30000 got " + capFirst);
}
const cap4 = attemptBudgetMs(fakeDeadline(60000), 4);
if (cap4 !== 15000) {
  throw new Error("60s/4 cap expected 15000 got " + cap4);
}

// 15s 超时后余 45s、3 候选 → 仍可换下一个
const capAfter = attemptBudgetMs(fakeDeadline(45000), 3);
if (capAfter !== 15000) {
  throw new Error("after 15s timeout cap " + capAfter);
}

console.log("fix24-stream-budget-gate: ok stream=" + STREAM_GENERATE_BUDGET_MS);