/**
 * FIX13：整轮生成墙钟硬截止（跨候选 / 跨 length 重试）。
 */

export const LENGTH_RETRY_MIN_REMAIN_MS = 60000;
export const MAX_LENGTH_RETRIES_PER_CANDIDATE = 2;

/** FIX23：单次尝试预算下限/上限（ms） */
export const ATTEMPT_BUDGET_MIN_MS = 6000;
export const ATTEMPT_BUDGET_MAX_MS = 15000;
export const FIRST_ATTEMPT_BUDGET_MAX_MS = 30000;

/** 流式 finish=length 重试：整轮剩余须 >10s */
export const STREAM_LENGTH_RETRY_MIN_REMAIN_MS = 10000;

/** FIX27：模型库行 attemptTimeoutMs 合法区间（ms） */
export const MODEL_ATTEMPT_TIMEOUT_MIN_MS = 5000;
export const MODEL_ATTEMPT_TIMEOUT_MAX_MS = 40000;
/** 推理型推荐单次上限（仍须在 5–40s 内） */
export const REASONING_ATTEMPT_TIMEOUT_LO = 20000;
export const REASONING_ATTEMPT_TIMEOUT_HI = 25000;

/** FIX24：流式直连通路整轮墙钟预算 */
export const STREAM_GENERATE_BUDGET_MS = 60000;

/**
 * 整轮墙钟预算（ms）。流式非 proxy → 60s；proxy 90/95s；非流式 22/45s（CF 同步）。
 */
export function resolveGenerateBudgetMs(body, proxy, streamMode) {
  const b = body || {};
  if (proxy) {
    return Object.prototype.hasOwnProperty.call(b, "intent") ||
      b.webProvided === true
      ? 90000
      : 95000;
  }
  if (streamMode) {
    return STREAM_GENERATE_BUDGET_MS;
  }
  return b.webProvided === true ||
    Object.prototype.hasOwnProperty.call(b, "intent")
    ? 22000
    : 45000;
}

/**
 * FIX23：按剩余候选均分墙钟，clamp(min,max)。
 * @param {ReturnType<createRoundDeadline>} roundDeadline
 * @param {number} attemptsLeft 含当前在内的剩余尝试数
 */
export function attemptBudgetMs(roundDeadline, attemptsLeft, opts) {
  const left = Math.max(1, Number(attemptsLeft) || 1);
  const rem =
    roundDeadline && typeof roundDeadline.remainingMs === "function"
      ? roundDeadline.remainingMs()
      : 0;
  if (rem <= 0) return ATTEMPT_BUDGET_MIN_MS;
  const isFirst = !!(opts && opts.isFirst);
  if (left === 1) {
    return Math.max(
      ATTEMPT_BUDGET_MIN_MS,
      Math.min(FIRST_ATTEMPT_BUDGET_MAX_MS, rem)
    );
  }
  let share;
  if (isFirst && left > 1) {
    share = Math.floor(rem * 0.5);
    return Math.max(
      ATTEMPT_BUDGET_MIN_MS,
      Math.min(FIRST_ATTEMPT_BUDGET_MAX_MS, share)
    );
  }
  share = Math.floor(rem / left);
  return Math.max(
    ATTEMPT_BUDGET_MIN_MS,
    Math.min(ATTEMPT_BUDGET_MAX_MS, share)
  );
}

/**
 * FIX27：解析模型库行 attemptTimeoutMs（5–40s）；非法 ⇒ null（回退均分 clamp）。
 * 推理型可在 20–25s 单独配置（仍在 5–40s 内）。
 */
export function parseModelAttemptTimeoutMs(target) {
  if (!target || typeof target !== "object") return null;
  const raw =
    target.attemptTimeoutMs != null
      ? target.attemptTimeoutMs
      : target.attempt_timeout_ms;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const ms = Math.floor(n);
  if (ms < MODEL_ATTEMPT_TIMEOUT_MIN_MS || ms > MODEL_ATTEMPT_TIMEOUT_MAX_MS) {
    return null;
  }
  return ms;
}

/**
 * FIX27：单次尝试预算上限（模型行优先，否则 FIX23 均分 clamp）。
 */
export function resolvePerAttemptBudgetCap(roundDeadline, attemptsLeft, target, opts) {
  const shared = attemptBudgetMs(roundDeadline, attemptsLeft, opts);
  const modelMs = parseModelAttemptTimeoutMs(target);
  if (modelMs != null) return modelMs;
  return shared;
}

export function canStreamLengthContentRetry(roundDeadline, lengthRetryCount) {
  const n = Number(lengthRetryCount) || 0;
  if (n >= MAX_LENGTH_RETRIES_PER_CANDIDATE) return false;
  if (
    !roundDeadline ||
    typeof roundDeadline.remainingMs !== "function"
  ) {
    return true;
  }
  return roundDeadline.remainingMs() > STREAM_LENGTH_RETRY_MIN_REMAIN_MS;
}

/** 单次尝试墙钟失败（整轮未标记 wallClockRound） */
export function isSingleAttemptWallClockFailure(result) {
  if (!result || typeof result !== "object") return false;
  if (result.wallClockRound) return false;
  const ue = result.upstreamError;
  if (ue && ue.kind === "timeout") return true;
  const err = String(result.error || "");
  if (/硬超时|Hard timeout|请求超时|timeout/i.test(err)) return true;
  return false;
}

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