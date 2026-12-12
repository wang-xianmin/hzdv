/**
 * FIX20：流水线候选失败/成功摘要（notes ② 行）。
 */

import { failureClassFromResult } from "./llm-failure.js";
import {
  isModelUnavailable,
  isQuotaError,
  isTransientRateLimit,
} from "./tier2-preference.js";

export function candidateFailDigestBucket(attempts) {
  const arr = attempts;
  if (!arr || typeof arr !== "object") {
    return [];
  }
  if (!arr._fix20FailDigest) arr._fix20FailDigest = [];
  return arr._fix20FailDigest;
}

/** 错误摘要短语（不含密钥/正文）。 */
export function candidateFailurePhrase(result, uiLang) {
  const en = uiLang === "en";
  if (isTransientRateLimit(result)) {
    return en ? "429 rate limit" : "429 限流";
  }
  if (isQuotaError(result)) {
    return en ? "402 quota" : "402 额度";
  }
  const st = Number(result && result.status) || 0;
  if (st === 402) {
    return en ? "402 quota" : "402 额度";
  }
  if (st === 404 || isModelUnavailable(result)) {
    return en ? "404 unavailable" : "404 不可用";
  }
  if (st === 400 || failureClassFromResult(result) === "upstream_business") {
    return en ? "400 business" : "400 业务";
  }
  if (st >= 500 && st < 600) {
    return en ? st + " upstream" : st + " 上游";
  }
  if (failureClassFromResult(result) === "config") {
    return en ? "config" : "配置缺失";
  }
  if (failureClassFromResult(result) === "wall_clock") {
    return en ? "timeout" : "超时";
  }
  if (st > 0) {
    return en ? "HTTP " + st : "HTTP " + st;
  }
  return en ? "failed" : "失败";
}

export function formatCandidateFailEntry(target, result, uiLang) {
  const label = String((target && (target.label || target.modelId)) || "?").slice(
    0,
    32
  );
  const phrase = candidateFailurePhrase(result, uiLang);
  return label + "（" + phrase + "）";
}

const PREFIX_FAIL_ZH = "② 候选失败：";
const PREFIX_FAIL_EN = "② Candidate failed: ";

export function refreshCandidateFailurePipelineNote(notes, entries, uiLang) {
  const list = notes || [];
  const prefix = uiLang === "en" ? PREFIX_FAIL_EN : PREFIX_FAIL_ZH;
  for (let i = list.length - 1; i >= 0; i--) {
    if (String(list[i]).indexOf(prefix) === 0) {
      list.splice(i, 1);
    }
  }
  if (!entries || !entries.length) return null;
  const sep = " · ";
  const line = prefix + entries.join(sep);
  list.push(line);
  return line;
}

/**
 * 记录一次候选失败（最多 3 条），更新 notes 中 ② 候选失败 行。
 */
export function recordCandidateFailureForPipeline(notes, attempts, uiLang, target, result) {
  const digest = candidateFailDigestBucket(attempts);
  if (digest.length < 3) {
    digest.push(formatCandidateFailEntry(target, result, uiLang || "zh"));
  }
  return refreshCandidateFailurePipelineNote(
    notes,
    digest,
    uiLang || "zh"
  );
}

export function resolveModelLabel(models, modelId, fallback) {
  const mid = String(modelId || "").trim();
  if (!mid) return String(fallback || "?").slice(0, 40);
  for (const m of models || []) {
    if (m && String(m.modelId || "").trim() === mid) {
      return String(m.label || m.modelId || mid).slice(0, 40);
    }
  }
  return mid.slice(0, 40);
}

export function pushTier2PointerPipelineNote(notes, tier2Pref, models, uiLang) {
  if (!tier2Pref || !tier2Pref.modelId) return null;
  const label = resolveModelLabel(models, tier2Pref.modelId, tier2Pref.modelId);
  const reason = String(tier2Pref.reason || "").slice(0, 40);
  const line =
    uiLang === "en"
      ? "② Tier2 pointer → " + label + (reason ? " (" + reason + ")" : "")
      : "② 第二梯队指针 → " + label + (reason ? "（" + reason + "）" : "");
  (notes || []).push(line);
  return line;
}

export function recordCandidateSkipForPipeline(
  notes,
  attempts,
  uiLang,
  target,
  phrase
) {
  const digest = candidateFailDigestBucket(attempts);
  if (digest.length < 3) {
    const label = String((target && (target.label || target.modelId)) || "?").slice(
      0,
      32
    );
    const p = String(phrase || "跳过").slice(0, 24);
    digest.push(label + "（" + p + "）");
  }
  return refreshCandidateFailurePipelineNote(
    notes,
    digest,
    uiLang || "zh"
  );
}

export function pushGenerateSuccessPipelineNote(notes, target, ordinal, uiLang) {
  const label = String(
    (target && (target.label || target.modelId)) || "auto"
  ).slice(0, 40);
  const n = Math.max(1, Number(ordinal) || 1);
  const line =
    uiLang === "en"
      ? "② Generate → " + label + " (candidate #" + n + ")"
      : "② 生成 → " + label + "（第 " + n + " 个可用）";
  (notes || []).push(line);
  return line;
}