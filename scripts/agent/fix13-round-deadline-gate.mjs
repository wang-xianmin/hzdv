import {
  canTokenBudgetLengthRetry,
  createRoundDeadline,
  LENGTH_RETRY_MIN_REMAIN_MS,
  MAX_LENGTH_RETRIES_PER_CANDIDATE,
  wallClockRoundResult,
} from "../../agent/functions/lib/llm-round-deadline.js";

const d = createRoundDeadline(5000, Date.now());
const cap = d.attemptTimeoutMs(75000, 500);
if (cap > d.remainingMs() + 5 || cap < 500) {
  throw new Error(
    "attempt cap should track remaining, got " + cap + " rem " + d.remainingMs()
  );
}

const lowRem = { remainingMs: () => 30000, isExpired: () => false };
if (canTokenBudgetLengthRetry(lowRem, 0)) {
  throw new Error("length x4 must not run when remaining < 60s");
}
if (canTokenBudgetLengthRetry(lowRem, MAX_LENGTH_RETRIES_PER_CANDIDATE)) {
  throw new Error("length x4 capped per candidate");
}

const wc = wallClockRoundResult(
  createRoundDeadline(95000, Date.now() - 96000),
  "zh",
  { phase: "candidate_loop", attempts: 3, lastMaxTokens: 8192 }
);
if (!wc.failureMeta || wc.failureMeta.phase !== "candidate_loop") {
  throw new Error("wall_clock result missing failureMeta");
}
if (!String(wc.error).includes("last_max_tokens=8192")) {
  throw new Error("wall_clock error missing last_max_tokens");
}

// mock 永不返回的上游：整轮须在 budget+余量内结束
const budgetMs = 600;
const deadline = createRoundDeadline(budgetMs);
const attemptMs = deadline.attemptTimeoutMs(75000, 100);
const hang = new Promise(function () {});
const raced = await Promise.race([
  hang,
  new Promise(function (resolve) {
    setTimeout(function () {
      resolve({ timedOut: true });
    }, attemptMs);
  }),
]);
if (!raced.timedOut) throw new Error("race should timeout");
if (deadline.elapsedMs() > budgetMs + 800) {
  throw new Error("round elapsed too long: " + deadline.elapsedMs());
}

console.log("fix13-round-deadline-gate: ok");