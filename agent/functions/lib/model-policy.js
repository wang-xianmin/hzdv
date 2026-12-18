/**
 * 模型时段策略 + 冷却运行态（P1 纯函数；KV 读写薄封装）。
 * 严格时段优先级序（不轮换）；planner 默认钉 minimax；vision 跳过免费。
 */

import { suggestedCooldownMs } from "./model-health.js";
import { identOf, tierOf } from "./tier2-preference.js";

const TIER2 = 2;

export const MODEL_RUNTIME_KV_PREFIX = "hzdv:model_runtime_v1:";

/** 与 confirmed_policy 一致（按 registry modelId 匹配，缺失则跳过） */
export const POLICY_MODEL_IDS = {
  chatBusiness: [
    "deepseek-flash",
    "qwen3.8-flash",
    "minimax-m3.1-flash",
    "gemini-3-flash-preview",
  ],
  chatOffHours: [
    "qwen3.8-flash",
    "deepseek-flash",
    "minimax-m3.1-flash",
    "gemini-3-flash-preview",
  ],
  /** planner 默认首选 minimax，再按时段 fallback */
  plannerBusiness: [
    "minimax-m3.1-flash",
    "deepseek-flash",
    "qwen3.8-flash",
  ],
  plannerOffHours: [
    "minimax-m3.1-flash",
    "qwen3.8-flash",
    "deepseek-flash",
  ],
  free: ["nvidia/nemotron-3-ultra-550b-a55b:free", "gemma-4-26b-a4b-it"],
};

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

function shanghaiLocal(nowMs) {
  const t = new Date(Number(nowMs) || Date.now());
  const utc = t.getTime() + t.getTimezoneOffset() * 60000;
  return new Date(utc + SHANGHAI_OFFSET_MS);
}

/** 周一至周五 09:00–12:00、14:00–18:00（Asia/Shanghai） */
export function isBusinessHours(nowMs) {
  const d = shanghaiLocal(nowMs);
  const wd = d.getDay();
  if (wd === 0 || wd === 6) return false;
  const mins = d.getHours() * 60 + d.getMinutes();
  const am = mins >= 9 * 60 && mins < 12 * 60;
  const pm = mins >= 14 * 60 && mins < 18 * 60;
  return am || pm;
}

export function effectiveEnabled(model, runtimeEntry, nowMs) {
  const now = Number(nowMs) || Date.now();
  if (!model || model.enabled === false) return false;
  const until = Number(runtimeEntry && runtimeEntry.cooldown_until) || 0;
  return until <= now;
}

export function readCooldown(runtimeEntry, nowMs) {
  const now = Number(nowMs) || Date.now();
  const until = Number(runtimeEntry && runtimeEntry.cooldown_until) || 0;
  if (until <= now) return null;
  return until;
}

export function runtimeKvKey(modelId) {
  return MODEL_RUNTIME_KV_PREFIX + String(modelId || "").trim();
}

export function buildCooldownEntry(result, prevEntry, nowMs) {
  const now = Number(nowMs) || Date.now();
  const ms = suggestedCooldownMs(result, now);
  return {
    cooldown_until: now + ms,
    last_error: String(
      (result && (result.error || result.status)) || "upstream_fail"
    ).slice(0, 240),
    error_count: (Number(prevEntry && prevEntry.error_count) || 0) + 1,
  };
}

export async function readModelRuntimeMap(kv, modelIds) {
  const out = {};
  if (!kv || typeof kv.get !== "function" || !Array.isArray(modelIds)) return out;
  await Promise.all(
    modelIds.map(async (id) => {
      const key = runtimeKvKey(id);
      try {
        const v = await kv.get(key, "json");
        if (v && typeof v === "object") out[id] = v;
      } catch (e) {}
    })
  );
  return out;
}

export async function markModelCooldown(kv, modelId, result, prevEntry, nowMs) {
  if (!kv || typeof kv.put !== "function" || !modelId) return null;
  const now = Number(nowMs) || Date.now();
  const entry = buildCooldownEntry(result, prevEntry, now);
  const ttlSec = Math.max(
    60,
    Math.ceil((entry.cooldown_until - now) / 1000) + 60
  );
  try {
    await kv.put(runtimeKvKey(modelId), JSON.stringify(entry), {
      expirationTtl: Math.min(86400 * 2, ttlSec),
    });
  } catch (e) {}
  return entry;
}

function isFreeModelId(modelId) {
  return POLICY_MODEL_IDS.free.includes(String(modelId || "").trim());
}

function priorityIdsForTask(task, business) {
  const t = String(task || "chat");
  if (t === "planner") {
    return business
      ? POLICY_MODEL_IDS.plannerBusiness.slice()
      : POLICY_MODEL_IDS.plannerOffHours.slice();
  }
  if (t === "background") {
    return POLICY_MODEL_IDS.free.concat(
      business ? POLICY_MODEL_IDS.chatBusiness : POLICY_MODEL_IDS.chatOffHours
    );
  }
  return business
    ? POLICY_MODEL_IDS.chatBusiness.slice()
    : POLICY_MODEL_IDS.chatOffHours.slice();
}

/**
 * @returns {{ queue: object[], excluded: {modelId,reason}[], business: boolean, emergencyFree: boolean, meta: object }}
 */
export function pickModelQueue(opts) {
  const models = (opts && opts.models) || [];
  const task = String((opts && opts.task) || "chat");
  const now = Number((opts && opts.now) != null ? opts.now : Date.now());
  const runtime = (opts && opts.runtime) || {};
  const preferVision = !!(opts && opts.preferVision);
  const emergencyFallback = opts && opts.emergencyFallback !== false;

  const business = isBusinessHours(now);
  const orderedIds = priorityIdsForTask(task, business);

  const byId = new Map();
  for (const m of models) {
    if (m && m.modelId) byId.set(String(m.modelId), m);
  }

  const excluded = [];
  const queue = [];
  let emergencyFree = false;

  const tryPush = (id, allowFree) => {
    const mid = String(id || "").trim();
    if (!mid) return;
    if (!allowFree && isFreeModelId(mid)) {
      excluded.push({ modelId: mid, reason: "free_not_allowed" });
      return;
    }
    if (preferVision && isFreeModelId(mid)) {
      excluded.push({ modelId: mid, reason: "vision_skip_free" });
      return;
    }
    const row = byId.get(mid);
    if (!row) return;
    if (!effectiveEnabled(row, runtime[mid], now)) {
      excluded.push({ modelId: mid, reason: "cooldown_or_disabled" });
      return;
    }
    queue.push(row);
  };

  for (const id of orderedIds) {
    if (task === "planner" && isFreeModelId(id)) continue;
    tryPush(id, task === "background" || task === "chat");
  }

  if (
    task === "chat" &&
    emergencyFallback &&
    queue.length === 0 &&
    !preferVision
  ) {
    for (const id of POLICY_MODEL_IDS.free) {
      tryPush(id, true);
    }
    if (queue.length) emergencyFree = true;
  }

  return {
    queue,
    excluded,
    business,
    emergencyFree,
    meta: {
      task,
      orderedIds: orderedIds.slice(),
      preferVision,
    },
  };
}

export function backgroundBudgetReservedHint() {
  return {
    reservedPercentMin: 3,
    reservedPercentMax: 5,
    enforced: false,
    note: "NOT-ENFORCED in P1",
  };
}

/** 在每个 tier2 连续段内按 policy 队列顺序重排（tier1/tier3 不动） */
export function reorderMixedQueueByPolicy(queue, policyOrderedModels) {
  if (!Array.isArray(queue) || !queue.length) return queue || [];
  const rank = new Map();
  (policyOrderedModels || []).forEach(function (m, i) {
    if (m && m.modelId) rank.set(String(m.modelId), i);
  });
  if (!rank.size) return queue.slice();

  const out = queue.slice();
  let i = 0;
  while (i < out.length) {
    if (tierOf(out[i]) !== TIER2) {
      i++;
      continue;
    }
    let j = i;
    while (j < out.length && tierOf(out[j]) === TIER2) j++;
    const seg = out.slice(i, j);
    seg.sort(function (a, b) {
      const ra = rank.has(identOf(a)) ? rank.get(identOf(a)) : 1e6;
      const rb = rank.has(identOf(b)) ? rank.get(identOf(b)) : 1e6;
      return ra - rb;
    });
    for (let k = 0; k < seg.length; k++) out[i + k] = seg[k];
    i = j;
  }
  return out;
}

export function pushPolicyPipelineNote(notes, picked, uiLang) {
  if (!picked || !picked.emergencyFree || !notes) return;
  notes.push(
    uiLang === "en"
      ? "② Policy: emergency free fallback"
      : "② 策略：紧急免费兜底"
  );
}

function queueItemRow(item) {
  if (!item || typeof item !== "object") return null;
  if (item.target && typeof item.target === "object") return item.target;
  return item;
}

/** 去掉 runtime 冷却中的候选（与 pickModelQueue 的 effectiveEnabled 一致） */
export function filterQueueByCooldown(queue, runtime, nowMs) {
  const now = Number(nowMs) || Date.now();
  const rt = runtime || {};
  return (queue || []).filter(function (item) {
    const row = queueItemRow(item);
    if (!row) return false;
    const id = String(row.modelId || "").trim();
    return effectiveEnabled(row, id ? rt[id] : null, now);
  });
}

/** tier1/tier3 仍在组装队列里时禁止 emergency（即使冷却后被滤光） */
export function shouldAppendEmergencyFree(assembledQueue, afterPolicyQueue, picked, preferVision) {
  if (preferVision) return false;
  if (!picked || !picked.emergencyFree) return false;
  if ((afterPolicyQueue || []).length > 0) return false;
  const assembled = assembledQueue || [];
  for (let i = 0; i < assembled.length; i++) {
    const t = tierOf(assembled[i]);
    if (t === 1 || t === 3) return false;
  }
  return true;
}

/** 仅当 shouldAppendEmergencyFree 为 true 时调用，向空队列追加免费模型 */
export function appendEmergencyFreeToQueue(queue, picked) {
  const q = (queue || []).slice();
  if (q.length > 0) return q;
  if (!picked || !picked.emergencyFree) return q;
  const seen = new Set();
  for (const m of picked.queue || []) {
    const id = String(m.modelId || "").trim();
    if (!id || seen.has(id)) continue;
    if (!POLICY_MODEL_IDS.free.includes(id)) continue;
    const tier = Number(m.tier) || 2;
    q.push({ target: m, via: "auto→emergency_free" });
    seen.add(id);
  }
  return q;
}

/**
 * chat 路径：过滤冷却 → 按时段策略重排 tier2 → 紧急免费追加。
 */
export async function applyChatModelPolicy(
  kv,
  queue,
  models,
  preferVision,
  notes,
  uiLang
) {
  const now = Date.now();
  const enabled = (models || []).filter(function (m) {
    return m && m.enabled !== false;
  });
  const idSet = new Set();
  const modelIds = [];
  for (const m of enabled) {
    const id = String(m.modelId || "").trim();
    if (id && !idSet.has(id)) {
      idSet.add(id);
      modelIds.push(id);
    }
  }
  const runtime = await readModelRuntimeMap(kv, modelIds);
  const picked = pickModelQueue({
    models: enabled,
    task: "chat",
    now,
    runtime,
    preferVision: !!preferVision,
  });
  const assembledQueue = queue;
  let q = filterQueueByCooldown(assembledQueue, runtime, now);
  q = reorderMixedQueueByPolicy(q, picked.queue);
  if (
    shouldAppendEmergencyFree(assembledQueue, q, picked, !!preferVision)
  ) {
    const lenBefore = q.length;
    q = appendEmergencyFreeToQueue(q, picked);
    if (q.length > lenBefore) {
      pushPolicyPipelineNote(notes, picked, uiLang);
    }
  }
  return { queue: q, picked };
}

/** 裸模型列表（llm-plan / planner）：仅 policy 可用队列，空则 [] */
export async function applyPlannerModelPolicy(kv, models) {
  const enabled = (models || []).filter(function (m) {
    return m && m.enabled !== false;
  });
  const modelIds = enabled.map(function (m) {
    return String(m.modelId || "").trim();
  }).filter(Boolean);
  const runtime = await readModelRuntimeMap(kv, modelIds);
  const picked = pickModelQueue({
    models: enabled,
    task: "planner",
    now: Date.now(),
    runtime,
  });
  return picked.queue.slice();
}

export async function readModelPolicyDiag(kv, models, readWithdrawnFn) {
  const readFn =
    readWithdrawnFn ||
    (await import("./tier2-preference.js")).readTier2WithdrawnIds;
  const withdrawnIds = Array.from(await readFn(kv));
  const modelIds = (models || [])
    .map(function (m) {
      return m && m.modelId;
    })
    .filter(Boolean);
  const runtime = await readModelRuntimeMap(kv, modelIds);
  const slim = {};
  for (const id of Object.keys(runtime)) {
    const e = runtime[id];
    slim[id] = {
      cooldown_until: e.cooldown_until,
      error_count: e.error_count,
      last_error: e.last_error,
    };
  }
  return { withdrawnIds, runtime: slim };
}