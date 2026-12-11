/**
 * LLM 失败分类、env 总闸与观测辅助（FIX1 A/B/C）。
 * 零 D1；仅读 env / systemSettings。
 */

import {
  isQuotaError,
  isModelUnavailable,
  advanceTier2Preference,
  formatTier2AdvanceNote,
} from "./tier2-preference.js";

export const REASONING_ONLY_ERROR_ZH =
  "模型仅返回思考内容（未输出可见正文，如 particle-ai/particle-1）";
export const REASONING_ONLY_ERROR_EN =
  "Model returned reasoning only (no visible assistant text; e.g. particle-ai/particle-1)";

/** 主闸：404 unavailable 回落（chat 循环 + 手选 tier2 降级） */
export function isChatFallbackUnavailableEnabled(env, systemSettings) {
  if (env && String(env.LLM_FALLBACK_UNAVAILABLE || "").trim() === "0") {
    return false;
  }
  if (
    systemSettings &&
    (systemSettings.llmFallbackUnavailable === false ||
      systemSettings.llmFallbackUnavailable === 0 ||
      systemSettings.llmFallbackUnavailable === "0")
  ) {
    return false;
  }
  return true;
}

/** plan 多候选重试（独立于 chat 闸） */
export function isPlanRetryUnavailableEnabled(env) {
  if (env && String(env.LLM_PLAN_RETRY_UNAVAILABLE || "").trim() === "0") {
    return false;
  }
  return true;
}

/** 恢复链路强制 auto（env 总闸 + 可选 client systemSettings） */
export function isRecoverUseAutoEnabled(env, systemSettings) {
  if (env && String(env.LLM_RECOVER_USE_AUTO || "").trim() === "0") {
    return false;
  }
  const ss = systemSettings || {};
  if (
    ss.llmRecoverUseAuto === false ||
    ss.llmRecoverUseAuto === 0 ||
    ss.llmRecoverUseAuto === "0"
  ) {
    return false;
  }
  return true;
}

/**
 * B1 failureClass（仅失败时）。
 * wall_clock | upstream_http | upstream_business | quota | config
 */
export function failureClassFromResult(result) {
  if (!result || typeof result !== "object") return "upstream_http";
  const reply = String(result.reply || result.text || "").trim();
  if (result.ok && reply) return undefined;

  if (result.reasoningOnly || result.skippableReason === "reasoning_only") {
    return "upstream_business";
  }

  const ue = result.upstreamError;
  const kind = ue && typeof ue === "object" ? String(ue.kind || "") : "";
  if (kind === "timeout" || kind === "network") return "wall_clock";

  if (isQuotaError(result)) return "quota";

  const status = Number(result.status);
  const err = String(result.error || "");
  if (/环境变量未配置|缺少 baseUrl|缺少 API Key|缺少 model|baseUrl 仍含/i.test(err)) {
    return "config";
  }

  if (kind === "business") return "upstream_business";
  if (kind === "http" || kind === "stream_frame") return "upstream_http";
  if (Number.isFinite(status) && status === 404) return "upstream_http";
  if (Number.isFinite(status) && status >= 400 && status < 500) return "upstream_http";
  if (Number.isFinite(status) && status >= 500) return "upstream_http";
  if (kind) return "upstream_http";
  return "upstream_http";
}

export function buildGenerateAttempt(target, via, result) {
  const reply = String((result && (result.reply || result.text)) || "").trim();
  return {
    label: target && target.label,
    modelId: target && target.modelId,
    preference:
      (target && target.preference) ||
      (via ? String(via).replace(/^auto→/, "") : ""),
    ok: !!(result && result.ok && reply),
    error: (result && result.error) || null,
    latencyMs: result && result.latencyMs,
    upstreamStatus: Number(result && result.status) || 0,
    usedVision: !!(result && result.usedVision),
    skippable: !!(
      result &&
      (result.reasoningOnly ||
        result.skippableReason === "reasoning_only" ||
        isModelUnavailable(result))
    ),
  };
}

/**
 * 失败后是否应跳过当前模型并尝试队列下一候选。
 * @param {Set<string>} skippedModelIds 请求内黑名单（modelId）
 */
export function shouldContinueAfterGenerateFailure(
  result,
  skippedModelIds,
  env,
  systemSettings
) {
  if (!result || typeof result !== "object") return false;
  const id = String(
    (result._targetModelId || result.modelId || "").trim()
  );
  if (result.reasoningOnly || result.skippableReason === "reasoning_only") {
    if (id) skippedModelIds.add(id);
    return isChatFallbackUnavailableEnabled(env, systemSettings);
  }
  if (!isChatFallbackUnavailableEnabled(env, systemSettings)) return false;
  if (!isModelUnavailable(result)) return false;
  if (id) skippedModelIds.add(id);
  return true;
}

export function filterQueueBySkipped(queue, skippedModelIds) {
  if (!skippedModelIds || !skippedModelIds.size) return queue;
  return (queue || []).filter(function (item) {
    const t = item && item.target;
    const mid = t && String(t.modelId || "").trim();
    return !mid || !skippedModelIds.has(mid);
  });
}

export function appendUpstreamNote(notes, result, uiLang) {
  if (!result || result.ok) return;
  const ue = result.upstreamError;
  if (!ue || typeof ue !== "object") return;
  const body = ue.body ? String(ue.body).slice(0, 200) : "";
  notes.push(
    (uiLang === "en" ? "Upstream error: " : "上游错误：") +
      (ue.host || "?") +
      " · HTTP " +
      (Number(ue.status) || 0) +
      (ue.kind ? " · " + ue.kind : "") +
      (body ? " · " + body : "")
  );
}

/** 结构化 warn；过滤 phone、截断 body */
export function warnUpstream(kind, status, modelId, bodySnippet, phone) {
  try {
    let body = String(bodySnippet || "").slice(0, 200);
    const ph = phone != null ? String(phone) : "";
    if (ph) {
      body = body.split(ph).join("[phone]");
    }
    console.warn(
      "[llm-upstream] kind=" +
        String(kind || "?") +
        " status=" +
        String(status || 0) +
        " model=" +
        String(modelId || "?") +
        (body ? " body=" + body : "")
    );
  } catch (e) {
    /* ignore */
  }
}

/**
 * quota / unavailable 统一推进 tier2 指针（每请求 ≤1 put；reason 区分 quota: / unavail:）。
 */
export async function afterGenerateAttemptSideEffects(
  env,
  kv,
  target,
  queueOriginal,
  tier2AdvanceState,
  result,
  noteOpts
) {
  if (!result || typeof result !== "object") return null;
  let kind = null;
  if (isQuotaError(result)) kind = "quota";
  else if (isModelUnavailable(result)) kind = "unavail";
  if (!kind) return null;
  const adv = await advanceTier2Preference(
    env,
    kv,
    target,
    queueOriginal,
    tier2AdvanceState,
    kind
  );
  if (adv && adv.wrote && noteOpts && noteOpts.notes) {
    const line = formatTier2AdvanceNote(
      adv,
      noteOpts.uiLang,
      noteOpts.failedLabel || (target && (target.label || target.modelId))
    );
    if (line) noteOpts.notes.push(line);
  }
  return adv;
}

export function reasoningOnlyUserError(uiLang) {
  return uiLang === "en" ? REASONING_ONLY_ERROR_EN : REASONING_ONLY_ERROR_ZH;
}

export function pinnedModelFailNote(uiLang, label, err) {
  const e = String(err || "error");
  return uiLang === "en"
    ? "Pinned model unavailable — " + (label || "?") + ": " + e
    : "原选模型不可用 — " + (label || "?") + "：" + e;
}