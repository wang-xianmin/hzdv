/**
 * LLM 失败分类、env 总闸与观测辅助（FIX1 A/B/C）。
 * 零 D1；仅读 env / systemSettings。
 */

import { appendSrvBuildMark } from "./build-stamp.js";

import {
  isQuotaError,
  isTransientRateLimit,
  isModelUnavailable,
} from "./model-health.js";
import {
  formatThrottledNote,
  noteTier2ModelWithdrawn,
  tierOf,
} from "./tier2-preference.js";
import {
  markModelCooldown,
  readModelRuntimeMap,
} from "./model-policy.js";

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

  if (isTransientRateLimit(result)) return "upstream_http";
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
  let failKind = "";
  if (result && !result.ok && !reply) {
    if (isTransientRateLimit(result)) failKind = "throttled";
    else if (isQuotaError(result)) failKind = "quota";
    else if (isModelUnavailable(result)) failKind = "unavail";
  }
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
    failKind: failKind || undefined,
    skippable: !!(
      result &&
      (result.reasoningOnly ||
        result.skippableReason === "reasoning_only" ||
        isModelUnavailable(result) ||
        isTransientRateLimit(result))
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
  if (isTransientRateLimit(result)) {
    if (id) skippedModelIds.add(id);
    return isChatFallbackUnavailableEnabled(env, systemSettings);
  }
  if (isQuotaError(result)) {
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

function hostFromBaseUrl(baseUrl) {
  try {
    return new URL(String(baseUrl || "").trim()).host || "";
  } catch (e) {
    return "";
  }
}

/** HTTP 200 业务错等同签名（本请求内连续命中则跳过该 modelId） */
export function normalizeBusinessErrorSignature(result) {
  if (!result || typeof result !== "object") return "";
  const fc = failureClassFromResult(result);
  if (fc !== "upstream_business" && fc !== "upstream_http") return "";
  const ue = result.upstreamError;
  const blob = (
    String(result.error || "") +
    " " +
    (ue && ue.body ? String(ue.body) : "")
  ).toLowerCase();
  const known =
    /list is not iterable|typeerror|cannot read propert|reasoning_only|upstream业务错误|上游业务错误/.exec(
      blob
    );
  if (known) return "biz:" + known[0];
  if (result.reasoningOnly || result.skippableReason === "reasoning_only") {
    return "biz:reasoning_only";
  }
  if (ue && ue.kind === "business" && blob.trim()) {
    return "biz:" + blob.replace(/\s+/g, " ").trim().slice(0, 96);
  }
  return "";
}

/**
 * FIX6-A：失败详情（host / model / HTTP / failureClass + message）
 */
export function formatStructuredFailureDetail(result, target, uiLang) {
  const ue = result && result.upstreamError;
  const host =
    (ue && String(ue.host || "").trim()) ||
    hostFromBaseUrl(target && target.baseUrl) ||
    "unknown";
  const model =
    String(
      (target && (target.modelId || target.label)) ||
        (result && result._targetModelId) ||
        ""
    ).trim() || "unknown";
  const httpStatus =
    Number(
      (result && result.status) ||
        (ue && ue.status) ||
        0
    ) || 0;
  const failureClass = failureClassFromResult(result) || "upstream_http";
  let message =
    String((result && result.error) || "").trim() ||
    (ue && ue.body ? String(ue.body).slice(0, 160) : "") ||
    (uiLang === "en" ? "unknown error" : "未知错误");
  const reqMax = result && result.requestedMaxTokens;
  const usage = result && result.completionUsage;
  const fmeta = result && result.failureMeta;
  if (fmeta && typeof fmeta === "object") {
    message +=
      " · phase=" +
      String(fmeta.phase != null ? fmeta.phase : "?") +
      " elapsed_ms=" +
      String(fmeta.elapsed_ms != null ? fmeta.elapsed_ms : "?") +
      " attempts=" +
      String(fmeta.attempts != null ? fmeta.attempts : "?") +
      " last_max_tokens=" +
      String(fmeta.last_max_tokens != null ? fmeta.last_max_tokens : "?");
  }
  if (reqMax || usage) {
    message +=
      " · max_tokens=" +
      (reqMax != null ? reqMax : "?") +
      " completion_tokens=" +
      (usage && usage.completion_tokens != null ? usage.completion_tokens : "?") +
      " reasoning_tokens=" +
      (usage && usage.reasoning_tokens != null ? usage.reasoning_tokens : "?");
  }
  const head =
    uiLang === "en" ? "Failure detail: " : "失败详情：";
  return (
    head +
    "host=" +
    host +
    " model=" +
    model +
    " HTTP=" +
    httpStatus +
    " class=" +
    failureClass +
    " · " +
    message
  );
}

export function appendUpstreamNote(notes, result, target, uiLang) {
  if (!result || result.ok) return;
  notes.push(formatStructuredFailureDetail(result, target, uiLang));
  const ue = result.upstreamError;
  if (!ue || typeof ue !== "object") return;
  const body = ue.body ? String(ue.body).slice(0, 200) : "";
  if (!body || String(result.error || "").includes(body.slice(0, 40))) return;
  notes.push(
    (uiLang === "en" ? "Upstream body: " : "上游体：") + body
  );
}

/**
 * FIX6-D：同一 model 连续同类业务错 → 本请求跳过（不写 KV）
 */
export function maybeSkipRepeatedBusinessFailure(
  result,
  target,
  skippedModelIds,
  bizSkipState,
  env,
  systemSettings
) {
  if (!isChatFallbackUnavailableEnabled(env, systemSettings)) return false;
  const sig = normalizeBusinessErrorSignature(result);
  if (!sig) return false;
  const mid = String((target && target.modelId) || "").trim();
  if (!mid) return false;
  const map =
    bizSkipState && bizSkipState.lastSigByModel
      ? bizSkipState.lastSigByModel
      : null;
  if (!map) return false;
  const prev = map.get(mid);
  if (prev === sig) {
    skippedModelIds.add(mid);
    return true;
  }
  map.set(mid, sig);
  return false;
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

export function formatCooldownNote(uiLang, failedLabel, untilMs) {
  const name = failedLabel || "?";
  const mins = Math.max(1, Math.ceil((Number(untilMs) - Date.now()) / 60000));
  return uiLang === "en"
    ? "Model cooldown: " + name + " (~" + mins + " min)"
    : "模型冷却：" + name + "（约 " + mins + " 分钟）";
}

/**
 * quota / unavailable / 瞬时限流：写入 runtime 冷却；404 tier2 另记 withdrawn。
 */
export async function afterGenerateAttemptSideEffects(
  env,
  kv,
  target,
  result,
  noteOpts
) {
  if (!result || typeof result !== "object") return null;
  const row = target && target.target ? target.target : target;
  const modelId = row && row.modelId ? String(row.modelId).trim() : "";
  const label =
    noteOpts && noteOpts.failedLabel
      ? noteOpts.failedLabel
      : row && (row.label || row.modelId);

  if (env && String(env.MODEL_POLICY_COOLDOWN_OFF || "") === "1") {
    return { wrote: false };
  }

  if (isTransientRateLimit(result)) {
    if (noteOpts && noteOpts.notes) {
      noteOpts.notes.push(formatThrottledNote(noteOpts.uiLang, label));
    }
    if (!modelId || !kv) return { wrote: false, transient: true };
    const runtime = await readModelRuntimeMap(kv, [modelId]);
    const entry = await markModelCooldown(
      kv,
      modelId,
      result,
      runtime[modelId]
    );
    if (entry && noteOpts && noteOpts.notes) {
      noteOpts.notes.push(
        formatCooldownNote(noteOpts.uiLang, label, entry.cooldown_until)
      );
    }
    return {
      wrote: !!entry,
      transient: true,
      cooldown_until: entry && entry.cooldown_until,
    };
  }

  let kind = null;
  if (isQuotaError(result)) kind = "quota";
  else if (isModelUnavailable(result)) kind = "unavail";
  if (!kind || !modelId || !kv) return null;

  if (
    kind === "unavail" &&
    row &&
    tierOf(row) === 2 &&
    !(env && String(env.TIER2_UNAVAIL_PREF_OFF || "") === "1")
  ) {
    await noteTier2ModelWithdrawn(kv, modelId);
  }

  const runtime = await readModelRuntimeMap(kv, [modelId]);
  const entry = await markModelCooldown(kv, modelId, result, runtime[modelId]);
  if (entry && noteOpts && noteOpts.notes) {
    noteOpts.notes.push(
      formatCooldownNote(noteOpts.uiLang, label, entry.cooldown_until)
    );
  }
  return { wrote: !!entry, kind, cooldown_until: entry && entry.cooldown_until };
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

function redactStackLine(line) {
  return String(line || "")
    .trim()
    .replace(/\bBearer\s+\S+/gi, "Bearer <redacted>")
    .replace(/https?:\/\/\S+/gi, "<url>")
    .slice(0, 240);
}

/** onRequest 顶层 catch：与上游 502 区分，标 app_error */
export function appErrorPayload(e, env) {
  const err = e && typeof e === "object" ? e : new Error(String(e));
  const errName = String(err.name || "Error");
  const frames = String(err.stack || "")
    .split("\n")
    .slice(1, 3)
    .map(redactStackLine)
    .filter(Boolean);
  return {
    success: false,
    failureClass: "app_error",
    error: appendSrvBuildMark(
      String(err.message || err || "llm-chat failed"),
      env
    ),
    upstreamStatus: 500,
    upstreamError: {
      kind: "app",
      errName,
      stackFrames: frames,
    },
  };
}