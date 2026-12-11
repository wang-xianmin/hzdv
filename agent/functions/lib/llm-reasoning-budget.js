/**
 * FIX7：推理模型生成 token 预算（finish=length + 空正文）
 */

import { normalizeEffort } from "./llm-effort.js";

const REASONING_MODEL_RE =
  /nemotron|deepseek[-_]?r1|\/o[13](-mini)?|reasoning|qwq|thinker|magistral/i;

const REASONING_FLOOR = 2048;
const REASONING_CEILING = 4096;
const ABS_MAX_TOKENS = 8192;

export function isReasoningCapableModel(target) {
  if (!target || typeof target !== "object") return false;
  const caps = target.caps;
  if (caps && (caps.reasoning === true || caps.reasoning === 1)) return true;
  if (normalizeEffort(target)) return true;
  const mid = String(target.modelId || target.id || "").toLowerCase();
  const label = String(target.label || "").toLowerCase();
  return REASONING_MODEL_RE.test(mid) || REASONING_MODEL_RE.test(label);
}

/** KV 行可选 maxTokens；否则 A 规则抬高推理模型下限 */
export function resolveGenerateMaxTokens(target, proposed) {
  const rowRaw = target && (target.maxTokens != null ? target.maxTokens : target.max_tokens);
  const row = parseInt(rowRaw, 10);
  if (Number.isFinite(row) && row > 0) {
    return Math.min(ABS_MAX_TOKENS, row);
  }
  let n = parseInt(proposed, 10);
  if (!Number.isFinite(n) || n <= 0) n = 1024;
  if (!isReasoningCapableModel(target)) return n;
  if (n < REASONING_FLOOR) n = REASONING_FLOOR;
  if (n > REASONING_CEILING) n = Math.min(n, ABS_MAX_TOKENS);
  return Math.min(ABS_MAX_TOKENS, Math.max(n, REASONING_FLOOR));
}

export function bumpMaxTokensForLengthRetry(current) {
  const cur = parseInt(current, 10);
  const base = Number.isFinite(cur) && cur > 0 ? cur : 512;
  return Math.min(ABS_MAX_TOKENS, base * 4);
}