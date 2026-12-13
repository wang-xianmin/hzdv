/**
 * FIX20：流水线候选失败/成功摘要（notes ② 行）。
 */

import { failureClassFromResult } from "./llm-failure.js";
import {
  isModelUnavailable,
  isQuotaError,
  isTransientRateLimit,
} from "./tier2-preference.js";

function candidateFailDigestState(attempts) {
  if (!attempts || typeof attempts !== "object") return null;
  if (!attempts._fix27FailByModel) {
    attempts._fix27FailByModel = { order: [], map: {} };
  }
  return attempts._fix27FailByModel;
}

export function candidateFailDigestBucket(attempts) {
  return candidateFailDigestState(attempts);
}

function formatDigestEntry(rec) {
  if (!rec) return "";
  let line = rec.label + "（" + rec.phrase + "）";
  if (rec.count > 1) line += "×" + rec.count;
  return line;
}

function digestEntriesFromState(state) {
  if (!state || !state.order || !state.map) return [];
  const out = [];
  for (let i = 0; i < state.order.length && out.length < 3; i++) {
    const mid = state.order[i];
    const rec = state.map[mid];
    if (!rec) continue;
    out.push(formatDigestEntry(rec));
  }
  return out;
}

function upsertCandidateFailRecord(state, target, result, uiLang) {
  if (!state) return;
  const mid =
    String((target && target.modelId) || "").trim() ||
    "label:" + String((target && target.label) || "?").slice(0, 32);
  const label = String((target && (target.label || target.modelId)) || "?").slice(
    0,
    32
  );
  const phrase = candidateFailurePhrase(result, uiLang);
  if (state.map[mid]) {
    state.map[mid].count += 1;
    state.map[mid].phrase = phrase;
    return;
  }
  if (state.order.length >= 3) return;
  state.order.push(mid);
  state.map[mid] = { label, phrase, count: 1 };
}

function upsertCandidateSkipRecord(state, target, phrase) {
  if (!state) return;
  const mid =
    String((target && target.modelId) || "").trim() ||
    "label:" + String((target && target.label) || "?").slice(0, 32);
  const label = String((target && (target.label || target.modelId)) || "?").slice(
    0,
    32
  );
  const p = String(phrase || "跳过").slice(0, 24);
  if (state.map[mid]) {
    state.map[mid].count += 1;
    state.map[mid].phrase = p;
    return;
  }
  if (state.order.length >= 3) return;
  state.order.push(mid);
  state.map[mid] = { label, phrase: p, count: 1 };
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
  const state = candidateFailDigestState(attempts);
  upsertCandidateFailRecord(state, target, result, uiLang || "zh");
  return refreshCandidateFailurePipelineNote(
    notes,
    digestEntriesFromState(state),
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
  const state = candidateFailDigestState(attempts);
  upsertCandidateSkipRecord(state, target, phrase);
  return refreshCandidateFailurePipelineNote(
    notes,
    digestEntriesFromState(state),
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