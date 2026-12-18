/**
 * FIX15：生成进度 trace（console + KV 环形缓冲，不落正文/phone）。
 */

import { pickKvBinding } from "./host.js";

export const LLM_DBG_KV_PREFIX = "llm:dbg:";
export const LLM_DBG_TTL_SEC = 3600;
export const LLM_DBG_MAX_EVENTS = 30;
export const LLM_DBG_PROGRESS_MS_DEFAULT = 60000;

export function isLlmDebugLogEnabled(env) {
  if (!env) return false;
  const v = String(env.LLM_DEBUG_LOG || "")
    .trim()
    .toLowerCase();
  return v === "1" || v === "true";
}

export function llmDebugProgressIntervalMs(env) {
  const n = parseInt(String((env && env.LLM_DEBUG_PROGRESS_MS) || ""), 10);
  if (Number.isFinite(n) && n >= 5000) return n;
  return LLM_DBG_PROGRESS_MS_DEFAULT;
}

export function createStreamProgressSampler(startedAtMs) {
  const started =
    startedAtMs != null && Number.isFinite(Number(startedAtMs))
      ? Number(startedAtMs)
      : Date.now();
  let chunks = 0;
  let bytes = 0;
  let chars = 0;
  let reasoning_chars = 0;
  let first_token_ms = null;

  return {
    onTransportChunk(byteLen) {
      chunks += 1;
      const n = Number(byteLen) || 0;
      if (n > 0) bytes += n;
    },
    onTokenDelta(contentPiece, reasoningPiece) {
      if (contentPiece) {
        const p = String(contentPiece);
        if (p) {
          chars += p.length;
          if (first_token_ms == null) first_token_ms = Date.now() - started;
        }
      }
      if (reasoningPiece) {
        const r = String(reasoningPiece);
        if (r) {
          reasoning_chars += r.length;
          if (first_token_ms == null) first_token_ms = Date.now() - started;
        }
      }
    },
    snapshot(status) {
      return {
        elapsed_ms: Date.now() - started,
        chunks,
        bytes,
        chars,
        reasoning_chars,
        first_token_ms,
        status: status || "running",
      };
    },
  };
}

export function formatLlmTraceLine(turnId, model, attempt, row) {
  const id = String(turnId || "-").slice(0, 40);
  const mid = String(model || "unknown").slice(0, 80);
  const att = Number(attempt) || 0;
  const r = row || {};
  return (
    "[llm-trace] id=" +
    id +
    " step=generate model=" +
    mid +
    " attempt=" +
    att +
    " elapsed_ms=" +
    (r.elapsed_ms != null ? r.elapsed_ms : 0) +
    " chunks=" +
    (r.chunks != null ? r.chunks : 0) +
    " chars=" +
    (r.chars != null ? r.chars : 0) +
    " reasoning_chars=" +
    (r.reasoning_chars != null ? r.reasoning_chars : 0) +
    " status=" +
    String(r.status || "running")
  );
}

function sanitizeDebugEvent(raw) {
  const e = raw && typeof raw === "object" ? raw : {};
  return {
    ts: Number(e.ts) || Date.now(),
    kind: String(e.kind || "progress").slice(0, 16),
    step: "generate",
    model: String(e.model || "").slice(0, 80),
    attempt: Number(e.attempt) || 0,
    elapsed_ms: Number(e.elapsed_ms) || 0,
    chunks: Number(e.chunks) || 0,
    bytes: Number(e.bytes) || 0,
    chars: Number(e.chars) || 0,
    reasoning_chars: Number(e.reasoning_chars) || 0,
    first_token_ms:
      e.first_token_ms != null ? Number(e.first_token_ms) || null : null,
    status: String(e.status || "running").slice(0, 16),
  };
}

export async function readLlmDebugLog(env, turnId) {
  const kv = pickKvBinding(env);
  const id = String(turnId || "").trim();
  if (!kv || !id) return [];
  const raw = await kv.get(LLM_DBG_KV_PREFIX + id);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

export async function appendLlmDebugEvent(env, turnId, event) {
  if (!isLlmDebugLogEnabled(env)) return false;
  const kv = pickKvBinding(env);
  const id = String(turnId || "").trim();
  if (!kv || !id) return false;
  try {
    const row = sanitizeDebugEvent(event);
    const key = LLM_DBG_KV_PREFIX + id;
    const list = await readLlmDebugLog(env, id);
    list.push(row);
    while (list.length > LLM_DBG_MAX_EVENTS) list.shift();
    await kv.put(key, JSON.stringify(list), {
      expirationTtl: LLM_DBG_TTL_SEC,
    });
    return true;
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    console.warn("[llm-debug] kv append failed:", msg);
    return false;
  }
}

/** @returns {{ stop: function }} */
export function startLlmStreamTrace(env, streamTrace) {
  const st = streamTrace && typeof streamTrace === "object" ? streamTrace : null;
  if (!st || !st.turnId) {
    return {
      sampler: createStreamProgressSampler(Date.now()),
      stop: function () {},
      emit: function () {},
    };
  }
  const started = st.startedAt != null ? st.startedAt : Date.now();
  const sampler = createStreamProgressSampler(started);
  const interval = llmDebugProgressIntervalMs(env);
  let lastEmitAt = started;

  async function emit(status, kind) {
    const snap = sampler.snapshot(status);
    const line = formatLlmTraceLine(
      st.turnId,
      st.model || "unknown",
      st.attempt,
      snap
    );
    console.log(line);
    await appendLlmDebugEvent(env, st.turnId, {
      ts: Date.now(),
      kind: kind || (status === "running" ? "progress" : "summary"),
      model: st.model || "",
      attempt: st.attempt,
      ...snap,
    });
  }

  const timer = setInterval(function () {
    const now = Date.now();
    if (now - lastEmitAt < interval - 50) return;
    lastEmitAt = now;
    emit("running", "progress").catch(function () {});
  }, interval);

  return {
    sampler,
    emit,
    stop: function (finalStatus) {
      clearInterval(timer);
      emit(finalStatus || "done", "summary").catch(function () {});
    },
  };
}

export function readMaintenanceSecret(request) {
  return String(
    (request && request.headers && request.headers.get("X-Maintenance-Secret")) ||
      ""
  ).trim();
}

export function isMaintenanceAuthorized(env, provided) {
  const expected = String((env && env.MAINTENANCE_SECRET) || "").trim();
  if (!expected) return false;
  return String(provided || "").trim() === expected;
}