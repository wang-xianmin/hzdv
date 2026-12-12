/**
 * 第 2 梯队「当前首选」指针（额度耗尽跳过）
 *
 * 背景：tier2 队列每次请求由 registryCandidates 固定重建（恒从 order#1 起撞）。
 *      免费额度耗尽后，每轮先白吃一次上游 429 / 业务错再换，浪费一个上游 RTT × 请求量。
 *      本模块提供一把「全站公用」的运行态指针：额度类失败后把 tier2 段**前旋**一格。
 *
 * 存储：独立小键 `hzdv:llm_tier2_pref_v1`。
 *      绝不写 `hzdv:llm_models_v1`（那是模型库全量键，UI 走整表覆盖，
 *      运行态指针写进去会与 UI 写路径互相丢更新）。
 *      value = `{ modelId, ts, reason }`；`expirationTtl` 到下一个 UTC 零点
 *      ⇒ 日切自动蒸发、零清理任务、不留残键。
 *
 * 写预算：每请求 ≤1 put（请求级 reqState 去重）；成功路径零 put；非额度类失败零 put。
 * 并发：last-write-wins（无锁无 CAS）⇒ 最坏多撞一次，可接受策略。
 *
 * 拨动语义：记「失败者在**原序列**（未旋转）中的后继 modelId」⇒ 前旋，非黑名单。
 *      指针失效（模型被禁用/删除/改名）⇒ 忽略指针回原序，且**绝不 put 清除**。
 *
 * 旁路：`preferVision=true` 忽略指针；`pinnedT1` 旁路绝对不变（只旋转 tier2 段）。
 *
 * 零 import（只用 Date / Math / console）⇒ 不依赖 D1 / passkey 域任何件。
 */

/** KV 键：运行态「当前首选 tier2 模型」指针（独立小键） */
export const TIER2_PREF_KV_KEY = "hzdv:llm_tier2_pref_v1";

/** 指针作用的目标梯队 */
const TIER = 2;

/**
 * 额度类白名单词（大小写不敏感；命中即视为额度类）。
 * 宁少拨不过拨：误报代价 = 好模型被跳一天，漏报代价 = 维持现状。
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

/** 429 正文硬标记 ⇒ 真额度/日限耗尽（非瞬时分鐘限流） */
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

/**
 * 显式排除标记（先于白名单判定；命中即非额度类）。
 * 这些都是「人工修复面」或「瞬时/配置面」错误，自动跳过会掩盖问题。
 */
const NON_QUOTA_MARKERS = [
  // 空内容（HTTP 200 但没吐字；文案里带 modelId / baseUrl / 密钥环境变量名）
  "上游返回空内容",
  "上游流式返回空内容",
  "empty stream",
  // 配置面
  "环境变量未配置",
  "baseUrl 仍含",
  "缺少 baseUrl",
  "缺少 API Key",
  "缺少 model",
  // 瞬时面
  "upstream timeout",
  "proxy_error",
  "请求超时",
  "非流式响应无法解析",
  "硬超时",
  "hard timeout",
  // 参数面（上下文超长 / token 上限，都不是额度问题）
  "context length exceeded",
  "context_length_exceeded",
  "maximum context length",
  "max_tokens",
];

/** 精确排除（整串相等才算命中） */
const NON_QUOTA_EXACT = ["empty"];

/* ------------------------------------------------------------------ 工具 */

/** 任意值 → 文本（对象用 JSON.stringify；失败返回空串） */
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

/**
 * 取队列项对应的模型行。
 * 兼容两种形状：llm-chat 的 `{ target: <模型行>, via }` 包装、llm-plan 的裸模型行。
 */
function rowOf(item) {
  if (!item || typeof item !== "object") return null;
  if (item.target && typeof item.target === "object") return item.target;
  return item;
}

/** 队列项所属梯队 */
export function tierOf(item) {
  const row = rowOf(item);
  if (!row) return 0;
  return Number(row.tier) || 0;
}

/** 队列项身份（指针身份字段 = modelId，见 D3） */
export function identOf(item) {
  const row = rowOf(item);
  if (!row) return "";
  return String(row.modelId || "").trim();
}

/**
 * 取队列里 tier2 的候选身份序（按队列顺序，去重）。
 * 用于「是否需要读指针」与「算失败者的后继」。
 */
export function collectTier2Identities(queue) {
  const out = [];
  if (!Array.isArray(queue)) return out;
  for (const item of queue) {
    if (tierOf(item) !== TIER) continue;
    const id = identOf(item);
    if (id && out.indexOf(id) < 0) out.push(id);
  }
  return out;
}

/**
 * 距下一个 UTC 零点的秒数（Workers KV 的 expirationTtl 下限是 60 秒，必须夹逼）。
 * 夹逼后的实际过期时间最多比 UTC 零点晚 60 秒（日切精度 ±1 分钟，可接受）。
 */
export function ttlToUtcMidnight(nowMs) {
  const now = Number(nowMs) || Date.now();
  const sec = Math.floor(now / 1000);
  const toMidnight = 86400 - (sec % 86400);
  return Math.max(60, Math.min(86400, toMidnight));
}

/* -------------------------------------------------------------- 额度判别 */

/** 汇总可能承载上游错误文案的字段 */
function collectHaystack(result) {
  const parts = [];
  const push = function (value, cap) {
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

/**
 * 429 是否带「日限/余额耗尽」硬标记；无正文 ⇒ false（按瞬时限流处理，FIX8-D）
 */
export function hasQuotaHardMarker(result) {
  const hay = collectHaystack(result).toLowerCase();
  if (!hay.trim()) return false;
  for (const marker of QUOTA_HARD_MARKERS) {
    if (hay.indexOf(String(marker).toLowerCase()) >= 0) return true;
  }
  return false;
}

/**
 * FIX8：瞬时分鐘限流（429 且无硬标记；含缺 body）
 */
export function isTransientRateLimit(result) {
  if (!result || typeof result !== "object") return false;
  if (Number(result.status) !== 429) return false;
  return !hasQuotaHardMarker(result);
}

/**
 * 额度类判别（唯一分类函数）。
 *
 * 顺序：先排除，后白名单。
 *   1. status===402            → 额度
 *   2. status===429            → 仅当正文含硬标记（否则 isTransientRateLimit）
 *   3. status===0 / 非有限    → 非额度
 *   …
 */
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


/** 已撤档 tier2 模型 id 列表（与指针同键存储；TTL 24h；容量上限） */
export const TIER2_WITHDRAWN_MAX = 50;
export const TIER2_WITHDRAWN_TTL_SEC = 86400;

/** 仅 404 响应下的正文加固词（不作独立 status 判定） */
const UNAVAILABLE_404_MARKERS = [
  "model not found",
  "does not exist",
  "invalid model",
  "no endpoints",
  "model_not_found",
];

/**
 * 模型不可用（仅 compat 上游结果；只吃 HTTP status===404）。
 * 顺序：429 → 401/403 → 0/非有限 → status===200 否 → status===404 → 加固词
 */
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

function normalizeWithdrawnIds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const id of raw) {
    const s = String(id || "").trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  }
  return out.slice(-TIER2_WITHDRAWN_MAX);
}

function trimWithdrawnIds(ids, addId) {
  let out = normalizeWithdrawnIds(ids);
  const s = String(addId || "").trim();
  if (s) {
    out = out.filter((x) => x !== s);
    out.push(s);
  }
  if (out.length > TIER2_WITHDRAWN_MAX) {
    out = out.slice(out.length - TIER2_WITHDRAWN_MAX);
  }
  return out;
}

async function readTier2Storage(kv) {
  const empty = {
    modelId: "",
    ts: 0,
    reason: "",
    withdrawnIds: [],
  };
  try {
    if (!kv || typeof kv.get !== "function") return empty;
    const raw = await kv.get(TIER2_PREF_KV_KEY);
    if (!raw) return empty;
    const obj = JSON.parse(String(raw));
    if (!obj || typeof obj !== "object") return empty;
    return {
      modelId: String(obj.modelId || "").trim(),
      ts: Number(obj.ts) || 0,
      reason: String(obj.reason || ""),
      withdrawnIds: normalizeWithdrawnIds(obj.withdrawnIds),
    };
  } catch (e) {
    return empty;
  }
}

/** 已撤档 tier2 模型集合（24h KV；fail-open 为空） */
export async function readTier2WithdrawnIds(kv) {
  const st = await readTier2Storage(kv);
  return new Set(st.withdrawnIds);
}

/** FIX21：维护诊断用（指针 + 撤档列表，不含密钥） */
export async function readTier2PointerDiag(kv) {
  const st = await readTier2Storage(kv);
  return {
    modelId: st.modelId || null,
    reason: String(st.reason || "").slice(0, 120),
    ts: Number(st.ts) || 0,
    withdrawnIds: Array.isArray(st.withdrawnIds) ? st.withdrawnIds.slice() : [],
  };
}

export function isTier2ModelInLibrary(models, modelId) {
  const id = String(modelId || "").trim();
  if (!id) return false;
  return (models || []).some(function (m) {
    return (
      m &&
      Number(m.tier) === TIER &&
      m.enabled !== false &&
      String(m.modelId || "").trim() === id
    );
  });
}

/** FIX22：运维手动设置 tier2 指针（TTL 24h；保留既有 withdrawnIds） */
export async function setTier2PointerManual(kv, modelId) {
  const id = String(modelId || "").trim();
  if (!id) {
    return { ok: false, error: "缺少 modelId" };
  }
  if (!kv || typeof kv.put !== "function") {
    return { ok: false, error: "KV 未绑定" };
  }
  const cur = await readTier2Storage(kv);
  const payload = {
    modelId: id,
    ts: Date.now(),
    reason: "manual:admin",
    withdrawnIds: cur.withdrawnIds,
  };
  await kv.put(TIER2_PREF_KV_KEY, JSON.stringify(payload), {
    expirationTtl: TIER2_WITHDRAWN_TTL_SEC,
  });
  return { ok: true };
}

/** FIX22：删除指针键，恢复库内自然顺序 */
export async function resetTier2PointerManual(kv) {
  if (!kv || typeof kv.delete !== "function") {
    return { ok: false, error: "KV 未绑定" };
  }
  await kv.delete(TIER2_PREF_KV_KEY);
  return { ok: true };
}

/**
 * 从失败者后继起找下一个不在撤档集合内的 tier2 身份。
 * @returns {string|null}
 */
export function pickNextTier2PrefId(seq, failedId, withdrawnSet) {
  if (!Array.isArray(seq) || !seq.length) return null;
  const failed = String(failedId || "").trim();
  const withdrawn = withdrawnSet || new Set();
  let start = 0;
  if (failed) {
    const at = seq.indexOf(failed);
    start = at >= 0 ? at + 1 : 0;
  }
  for (let i = 0; i < seq.length; i++) {
    const id = String(seq[(start + i) % seq.length] || "").trim();
    if (!id) continue;
    if (failed && id === failed) continue;
    if (withdrawn.has(id)) continue;
    return id;
  }
  return null;
}

/** 队列里去掉已撤档的 tier2 项（tier1/tier3 不动） */
export function omitWithdrawnTier2FromQueue(queue, withdrawnSet) {
  if (!withdrawnSet || !withdrawnSet.size) return queue;
  if (!Array.isArray(queue)) return queue;
  return queue.filter(function (item) {
    if (tierOf(item) !== TIER) return true;
    const id = identOf(item);
    return !id || !withdrawnSet.has(id);
  });
}

/** 裸模型行列表：去掉已撤档的 tier2 */
export function omitWithdrawnTier2FromModels(models, withdrawnSet) {
  if (!withdrawnSet || !withdrawnSet.size) return models;
  if (!Array.isArray(models)) return models;
  return models.filter(function (m) {
    if (!m || Number(m.tier) !== TIER) return true;
    const id = String(m.modelId || "").trim();
    return !id || !withdrawnSet.has(id);
  });
}

/**
 * quota / unavailable 统一推进 tier2 指针（每请求 ≤1 put；reason 区分 quota: / unavail:）。
 * @param {"quota"|"unavail"} kind
 * @returns {Promise<{ wrote: boolean, nextId?: string, reason?: string, kind?: string }|null>}
 */
export async function advanceTier2Preference(
  env,
  kv,
  failedTarget,
  queue,
  reqState,
  kind
) {
  try {
    if (reqState && reqState.enabled === false) return { wrote: false };
    if (reqState && reqState.noted) return { wrote: false };
    if (env && String(env.TIER2_PREF_OFF || "") === "1") return { wrote: false };
    if (kind === "unavail" && env && String(env.TIER2_UNAVAIL_PREF_OFF || "") === "1") {
      return { wrote: false };
    }
    if (!kv || typeof kv.put !== "function") return { wrote: false };
    if (!failedTarget || typeof failedTarget !== "object") return { wrote: false };
    if (Number(failedTarget.tier) !== TIER) return { wrote: false };

    const failedId = String(failedTarget.modelId || "").trim();
    if (!failedId) return { wrote: false };

    const seq = collectTier2Identities(queue);
    if (!seq.length) return { wrote: false };
    if (seq.indexOf(failedId) < 0) return { wrote: false };

    const cur = await readTier2Storage(kv);
    let withdrawnIds = cur.withdrawnIds.slice();
    if (kind === "unavail") {
      withdrawnIds = trimWithdrawnIds(withdrawnIds, failedId);
    }
    const withdrawnSet = new Set(withdrawnIds);
    const nextId = pickNextTier2PrefId(seq, failedId, withdrawnSet);
    if (!nextId) return { wrote: false };

    const reason =
      (kind === "quota" ? "quota:" : "unavail:") + failedId;
    const payload = {
      modelId: nextId,
      ts: Date.now(),
      reason,
      withdrawnIds,
    };

    if (reqState) reqState.noted = true;
    await kv.put(TIER2_PREF_KV_KEY, JSON.stringify(payload), {
      expirationTtl: TIER2_WITHDRAWN_TTL_SEC,
    });
    return { wrote: true, nextId, reason, kind };
  } catch (e) {
    try {
      console.warn("[tier2-pref] advance failed:", (e && e.message) || e);
    } catch (e2) {
      /* ignore */
    }
    return { wrote: false };
  }
}

export async function noteUnavailableFailure(env, kv, failedTarget, queue, reqState) {
  const r = await advanceTier2Preference(
    env,
    kv,
    failedTarget,
    queue,
    reqState,
    "unavail"
  );
  return !!(r && r.wrote);
}

/* -------------------------------------------------------------- 指针读写 */

/**
 * 读指针。返回 `{ modelId, ts, reason }` 或 null。
 * fail-open：异常 / 无键 / 值损坏 ⇒ null（静默回原序，绝不抛）。
 */
export async function readTier2Preference(kv) {
  try {
    const st = await readTier2Storage(kv);
    if (!st.modelId) return null;
    return {
      modelId: st.modelId,
      ts: st.ts,
      reason: st.reason,
    };
  } catch (e) {
    return null;
  }
}

/**
 * 纯函数：tier2 连续段内真旋转，使指针模型成为段首（后继按原序接上，段尾回到指针前）。
 *
 * - 只动 tier2 段（tier1 / tier3 的位置与内容一字不变）
 * - newSeg = seg.slice(at).concat(seg.slice(0, at))（非把指针项 splice 提前）
 * - 段内重复 identity 按首次出现去重后再旋转
 * - 指针为空 / 不在段内 / 段长 ≤1 ⇒ 原样返回（引用同一数组）
 * - 永远返回**新数组**，不改原数组（调用点据此保留「原序列」）
 */
export function rotateTier2Queue(queue, prefId) {
  if (!Array.isArray(queue) || !queue.length) return queue;
  const pref = String(prefId || "").trim();
  if (!pref) return queue;

  // 找 tier2 的连续段
  const segments = [];
  let cur = [];
  for (let i = 0; i < queue.length; i++) {
    if (tierOf(queue[i]) === TIER) {
      cur.push(i);
    } else if (cur.length) {
      segments.push(cur);
      cur = [];
    }
  }
  if (cur.length) segments.push(cur);
  if (!segments.length) return queue;

  // 取「包含指针模型」的最长连续段
  let hit = null;
  for (const seg of segments) {
    let at = -1;
    for (let k = 0; k < seg.length; k++) {
      if (identOf(queue[seg[k]]) === pref) {
        at = k;
        break;
      }
    }
    if (at < 0) continue;
    if (!hit || seg.length > hit.seg.length) hit = { seg, at };
  }
  if (!hit) return queue;

  const idxs = hit.seg;
  const segItems = idxs.map((i) => queue[i]);
  const seen = new Set();
  const deduped = [];
  for (const item of segItems) {
    const id = identOf(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(item);
  }
  if (deduped.length <= 1) return queue;

  let at = -1;
  for (let k = 0; k < deduped.length; k++) {
    if (identOf(deduped[k]) === pref) {
      at = k;
      break;
    }
  }
  if (at < 0) return queue;

  const newSeg = deduped.slice(at).concat(deduped.slice(0, at));

  if (newSeg.length === idxs.length) {
    const out = queue.slice();
    for (let j = 0; j < idxs.length; j++) out[idxs[j]] = newSeg[j];
    return out;
  }

  const segStart = idxs[0];
  const segEnd = idxs[idxs.length - 1];
  return queue.slice(0, segStart).concat(newSeg, queue.slice(segEnd + 1));
}

/**
 * 额度类失败后的唯一 put 落点（前旋拨动）。
 *
 * @param {object} env          环境变量（可用 TIER2_PREF_OFF=1 紧急关闸）
 * @param {object} kv           KV 绑定
 * @param {object} failedTarget 失败的模型行（必须是 tier2）
 * @param {Array}  queue        **原序列**（未旋转）的队列，用来算「失败者的后继」
 * @param {object} reqState     请求级状态 `{ noted, enabled }` ⇒ 每请求 ≤1 put
 * @returns {Promise<boolean>}  是否真的写了
 */
export async function noteQuotaFailure(env, kv, failedTarget, queue, reqState) {
  const r = await advanceTier2Preference(
    env,
    kv,
    failedTarget,
    queue,
    reqState,
    "quota"
  );
  return !!(r && r.wrote);
}

/** notes 用：区分额度推进 vs 撤档推进 */
export function formatTier2AdvanceNote(adv, uiLang, failedLabel) {
  if (!adv || !adv.wrote || !adv.nextId) return "";
  const name = failedLabel || "?";
  if (adv.kind === "quota") {
    return uiLang === "en"
      ? "Tier2 pointer (quota): " + name + " → prefer " + adv.nextId
      : "Tier2 指针（额度）：" + name + " 耗尽 → 首选 " + adv.nextId;
  }
  return uiLang === "en"
    ? "Tier2 pointer (withdrawn): " + name + " → prefer " + adv.nextId
    : "Tier2 指针（撤档）：" + name + " 不可用 → 首选 " + adv.nextId;
}

/** FIX8-C：瞬时限流说明（不写 KV） */
export function formatThrottledNote(uiLang, failedLabel) {
  const name = failedLabel || "?";
  return uiLang === "en"
    ? "Rate limited (429, transient): " + name + " — try next candidate this turn (pointer unchanged)"
    : "被限流(429，瞬时)：" + name + " — 本轮回换候选（指针未动）";
}
