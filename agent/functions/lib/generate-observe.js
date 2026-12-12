/**
 * FIX14：⑥ 生成阶段可观测（起播 note + 15s 心跳）。
 */

export const GEN_HEARTBEAT_INTERVAL_MS = 15000;
export const GEN_HEARTBEAT_MAX = 6;

export function formatGenerateStartNote(
  modelId,
  viaProxy,
  budgetMs,
  timeoutMs,
  uiLang
) {
  const via = viaProxy ? "proxy" : "direct";
  const mid = String(modelId || "auto").trim() || "auto";
  const budget = Number(budgetMs) > 0 ? Number(budgetMs) : 0;
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
  if (uiLang === "en") {
    return (
      "⑥ Generate → " +
      mid +
      " · via " +
      via +
      " · budget " +
      budget +
      "ms · timeout " +
      timeout +
      "ms"
    );
  }
  return (
    "⑥ 生成 → " +
    mid +
    " · via " +
    via +
    " · budget " +
    budget +
    "ms · timeout " +
    timeout +
    "ms"
  );
}

export function formatGenerateHeartbeatNote(elapsedSec, modelId, uiLang) {
  const mid = String(modelId || "auto").trim() || "auto";
  const sec = Math.max(0, Math.floor(Number(elapsedSec) || 0));
  if (uiLang === "en") {
    return "⑥ … " + sec + "s elapsed · model " + mid;
  }
  return "⑥ … 已 " + sec + "s · 模型 " + mid;
}

/**
 * @param {function(string): void} sendNote
 * @returns {function(): void} stop
 */
export function createGenerateHeartbeat(sendNote, opts) {
  opts = opts || {};
  const startedAt = opts.startedAt != null ? opts.startedAt : Date.now();
  const modelId = opts.modelId || "auto";
  const uiLang = opts.uiLang || "zh";
  let count = 0;
  const timer = setInterval(function () {
    if (count >= GEN_HEARTBEAT_MAX) {
      clearInterval(timer);
      return;
    }
    count += 1;
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    sendNote(formatGenerateHeartbeatNote(sec, modelId, uiLang));
  }, GEN_HEARTBEAT_INTERVAL_MS);
  return function stopHeartbeat() {
    clearInterval(timer);
  };
}

export function pushGenerateNote(api, notesArr, text) {
  const t = String(text || "").trim();
  if (!t) return;
  if (api && api.send) api.send("note", { text: t });
  if (Array.isArray(notesArr)) notesArr.push(t);
}