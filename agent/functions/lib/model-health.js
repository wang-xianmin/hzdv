/**
 * 上游结果健康判别 + 冷却时长建议（从 tier2-preference 额度逻辑抽出，供 model-policy 使用）。
 */

const QUOTA_WORDS = [
  "insufficient_quota",
  "insufficient quota",
  "quota",
  "exceeded",
  "arrearage",
  "resource_exhausted",
  "额度",
  "配额",
  "余额不足",
  "欠费",
];

const QUOTA_HARD_MARKERS = [
  "free-models-per-day",
  "daily limit",
  "per day",
  "per-day",
  "insufficient credit",
  "quota exhausted",
  "insufficient_quota",
  "exceeded your current quota",
  "usage limit",
  "credit balance",
];

const NON_QUOTA_MARKERS = [
  "上游返回空内容",
  "upstream timeout",
  "proxy_error",
  "请求超时",
  "context length exceeded",
  "maximum context length",
];

const NON_QUOTA_EXACT = ["empty"];

function toText(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object") {
    try {
      return JSON.stringify(value);
    } catch (e) {
      return "";
    }
  }
  return "";
}

export function collectHaystack(result) {
  const parts = [];
  const push = (value, cap) => {
    const s = toText(value);
    if (!s) return;
    parts.push(cap ? s.slice(0, cap) : s);
  };
  push(result.error, 1200);
  push(result.text, 800);
  const data = result.data;
  if (data && typeof data === "object") {
    push(data.code, 200);
    push(data.message, 800);
    push(data.msg, 800);
    push(data.detail, 800);
    push(data.raw, 800);
    push(data.error, 800);
  }
  return parts.join("\n");
}

export function hasQuotaHardMarker(result) {
  const hay = collectHaystack(result).toLowerCase();
  if (!hay.trim()) return false;
  for (const marker of QUOTA_HARD_MARKERS) {
    if (hay.indexOf(String(marker).toLowerCase()) >= 0) return true;
  }
  return false;
}

export function isTransientRateLimit(result) {
  if (!result || typeof result !== "object") return false;
  if (Number(result.status) !== 429) return false;
  return !hasQuotaHardMarker(result);
}

export function isQuotaError(result) {
  if (!result || typeof result !== "object") return false;
  const status = Number(result.status);
  if (status === 402) return true;
  if (status === 429) return hasQuotaHardMarker(result);
  if (!Number.isFinite(status) || status === 0) return false;
  if (status === 401 || status === 403) return false;
  if (status >= 500) return false;
  if (status !== 200) return false;

  const hay = collectHaystack(result);
  if (!hay) return false;
  const low = hay.toLowerCase();
  for (const marker of NON_QUOTA_MARKERS) {
    if (low.indexOf(String(marker).toLowerCase()) >= 0) return false;
  }
  const errText = String(result.error == null ? "" : result.error).trim().toLowerCase();
  for (const exact of NON_QUOTA_EXACT) {
    if (errText === String(exact).toLowerCase()) return false;
  }
  for (const word of QUOTA_WORDS) {
    if (low.indexOf(String(word).toLowerCase()) >= 0) return true;
  }
  return false;
}

/** 距下一个 UTC 零点的秒数（KV expirationTtl 下限 60） */
export function ttlToUtcMidnight(nowMs) {
  const now = Number(nowMs) || Date.now();
  const sec = Math.floor(now / 1000);
  const toMidnight = 86400 - (sec % 86400);
  return Math.max(60, Math.min(86400, toMidnight));
}

const TRANSIENT_COOLDOWN_MS = 15 * 60 * 1000;
const TIMEOUT_COOLDOWN_MS = 10 * 60 * 1000;
const UNAVAILABLE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * 建议冷却毫秒数：404 unavailable 24h；瞬时限流 15min；硬额度至 UTC 日切；超时 10min。
 */
export function suggestedCooldownMs(result, nowMs) {
  const now = Number(nowMs) || Date.now();
  if (isQuotaError(result)) {
    if (Number(result.status) === 429 && isTransientRateLimit(result)) {
      return TRANSIENT_COOLDOWN_MS;
    }
    return ttlToUtcMidnight(now) * 1000;
  }
  if (isTransientRateLimit(result)) return TRANSIENT_COOLDOWN_MS;
  if (isModelUnavailable(result)) return UNAVAILABLE_COOLDOWN_MS;
  const status = Number(result && result.status);
  if (status === 408 || status === 504) return TIMEOUT_COOLDOWN_MS;
  const hay = collectHaystack(result || {}).toLowerCase();
  if (hay.includes("timeout") || hay.includes("超时")) return TIMEOUT_COOLDOWN_MS;
  return TRANSIENT_COOLDOWN_MS;
}

const UNAVAILABLE_404_MARKERS = [
  "model not found",
  "does not exist",
  "invalid model",
  "no endpoints",
  "model_not_found",
];

export function isModelUnavailable(result) {
  if (!result || typeof result !== "object") return false;
  const status = Number(result.status);
  if (status === 429) return false;
  if (!Number.isFinite(status) || status === 0) return false;
  if (status === 401 || status === 403) return false;
  if (status === 200) return false;
  if (status !== 404) return false;

  const hay = collectHaystack(result).toLowerCase();
  if (!hay) return true;
  for (const marker of UNAVAILABLE_404_MARKERS) {
    if (hay.indexOf(marker) >= 0) return true;
  }
  return true;
}