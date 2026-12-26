/**
 * 档2 webintel 循环状态：仅 KV，TTL 120s。
 */

const KEY_PREFIX = "webintel:loop:";
export const TTL_SEC = 120;
export const MAX_EXTRA_STEPS = 4;
export const MAX_LOOP_WALL_MS = 90000;

function loopKey(loopId) {
  return KEY_PREFIX + String(loopId || "");
}

export function newLoopId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function putWebIntelLoop(kv, record) {
  const key = loopKey(record.loopId);
  await kv.put(key, JSON.stringify(record), { expirationTtl: TTL_SEC });
}

export async function getWebIntelLoop(kv, loopId) {
  if (!kv || !loopId) return null;
  const raw = await kv.get(loopKey(loopId));
  if (!raw) return null;
  try {
    const row = JSON.parse(raw);
    if (!row || typeof row !== "object") return null;
    return row;
  } catch (e) {
    return null;
  }
}

export async function deleteWebIntelLoop(kv, loopId) {
  if (!kv || !loopId) return;
  await kv.delete(loopKey(loopId));
}

export function isLoopExpired(loop) {
  if (!loop || loop.loopStartedAt == null) return true;
  return Date.now() - Number(loop.loopStartedAt) > MAX_LOOP_WALL_MS;
}

export function normalizeDecisionText(s) {
  return String(s || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim();
}

export function normalizePendingQuery(q) {
  const t = normalizeDecisionText(q);
  if (!t || t.length < 1) return "";
  return t.slice(0, 200);
}

export function normalizePendingUrl(u) {
  const t = normalizeDecisionText(u);
  if (!t || t.length < 1) return "";
  return t.slice(0, 500);
}

export async function issueWebIntelLoop(kv, { phone, message, webCtx }) {
  const loopId = newLoopId();
  const record = {
    loopId,
    phone: String(phone || ""),
    message: String(message || "").trim(),
    loopStartedAt: Date.now(),
    stepCount: 0,
    pendingDecision: null,
    webCtx: String(webCtx != null ? webCtx : ""),
  };
  await putWebIntelLoop(kv, record);
  return record;
}