/**
 * FIX13：整轮生成墙钟硬截止（跨候选 / 跨 length 重试）。
 */

export const LENGTH_RETRY_MIN_REMAIN_MS = 60000;
export const MAX_LENGTH_RETRIES_PER_CANDIDATE = 2;

export function createRoundDeadline(budgetMs, startedAtMs) {
  const startedAt =
    startedAtMs != null && Number.isFinite(Number(startedAtMs))
      ? Number(startedAtMs)
      : Date.now();
  const budget = Math.max(1000, Number(budgetMs) || 45000);
  const deadlineAt = startedAt + budget;
  return {
    budgetMs: budget,
    startedAt,
    deadlineAt,
    remainingMs() {
      return Math.max(0, deadlineAt - Date.now());
    },
    elapsedMs() {
      return Date.now() - startedAt;
    },
    isExpired() {
      return Date.now() >= deadlineAt;
    },
    attemptTimeoutMs(perAttemptCap, floorMs) {
      const cap = Number(perAttemptCap) > 0 ? Number(perAttemptCap) : 75000;
      const floor = Number(floorMs) > 0 ? Number(floorMs) : 1000;
      const rem = deadlineAt - Date.now();
      if (rem <= 0) return floor;
      return Math.max(floor, Math.min(cap, rem));
    },
  };
}

export function canTokenBudgetLengthRetry(roundDeadline, lengthRetryCount) {
  const n = Number(lengthRetryCount) || 0;
  if (n >= MAX_LENGTH_RETRIES_PER_CANDIDATE) return false;
  if (
    !roundDeadline ||
    typeof roundDeadline.remainingMs !== "function"
  ) {
    return n < 1;
  }
  return roundDeadline.remainingMs() > LENGTH_RETRY_MIN_REMAIN_MS;
}

export function wallClockRoundResult(roundDeadline, uiLang, meta) {
  const en = uiLang === "en";
  const elapsed =
    roundDeadline && typeof roundDeadline.elapsedMs === "function"
      ? roundDeadline.elapsedMs()
      : 0;
  const phase =
    meta && meta.phase != null ? String(meta.phase) : "generate";
  const attemptN =
    meta && meta.attempts != null ? String(meta.attempts) : "?";
  const lastMax =
    meta && meta.lastMaxTokens != null ? String(meta.lastMaxTokens) : "?";
  const detail =
    (en ? "Round wall clock exceeded" : "整轮墙钟预算已用尽") +
    " · phase=" +
    phase +
    " elapsed_ms=" +
    elapsed +
    " attempts=" +
    attemptN +
    " last_max_tokens=" +
    lastMax;
  return {
    ok: false,
    status: 504,
    data: null,
    latencyMs: elapsed,
    error: detail,
    reply: "",
    wallClockRound: true,
    upstreamError: {
      host: "",
      status: 504,
      body: "",
      kind: "timeout",
    },
    failureMeta: {
      phase,
      elapsed_ms: elapsed,
      attempts: attemptN,
      last_max_tokens: lastMax,
    },
  };
}