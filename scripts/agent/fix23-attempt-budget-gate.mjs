import {
  ATTEMPT_BUDGET_MIN_MS,
  ATTEMPT_BUDGET_MAX_MS,
  FIRST_ATTEMPT_BUDGET_MAX_MS,
  attemptBudgetMs,
  createRoundDeadline,
  isSingleAttemptWallClockFailure,
} from "../../agent/functions/lib/llm-round-deadline.js";

const d = createRoundDeadline(22000, Date.now());
// 22s / 3 候选 ≈ 7333
const cap3 = attemptBudgetMs(d, 3);
if (cap3 < ATTEMPT_BUDGET_MIN_MS || cap3 > ATTEMPT_BUDGET_MAX_MS) {
  throw new Error("cap3 range " + cap3);
}
if (cap3 < 7000 || cap3 > 8000) {
  throw new Error("cap3 expected ~7333 got " + cap3);
}

const d2 = createRoundDeadline(50000, Date.now());
const capMax = attemptBudgetMs(d2, 1);
if (capMax !== FIRST_ATTEMPT_BUDGET_MAX_MS) {
  throw new Error("cap clamp max " + capMax);
}

const d3 = createRoundDeadline(10000, Date.now());
const capMin = attemptBudgetMs(d3, 5);
if (capMin !== ATTEMPT_BUDGET_MIN_MS) {
  throw new Error("cap clamp min " + capMin);
}

const ht = {
  ok: false,
  error: "生成硬超时 7000ms（避免 CF HTML 502）",
  upstreamError: { kind: "timeout", status: 0, body: "" },
};
if (!isSingleAttemptWallClockFailure(ht)) {
  throw new Error("hard timeout should be single wall clock");
}
if (isSingleAttemptWallClockFailure({ ok: false, wallClockRound: true })) {
  throw new Error("round wall clock excluded");
}

// 用例 2：首候选约 8s 后剩余 14s、余 2 候选 → 单次 cap≈7s（可换下一个）
const d4 = createRoundDeadline(22000, Date.now() - 8000);
const cap2 = attemptBudgetMs(d4, 2);
if (cap2 < 6500 || cap2 > 7500) {
  throw new Error("cap2 after partial round " + cap2);
}

console.log("fix23-attempt-budget-gate: ok cap3=" + cap3 + " cap2=" + cap2);