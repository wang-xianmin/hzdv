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
 * 额度类判别（唯一分类函数）。
 *
 * 顺序：先排除，后白名单。
 *   1. status===429            → 额度（恒真）
 *   2. status===0 / 非有限    → 非额度（超时 / 网络 / 缺密钥）
 *   3. status===401 / 403     → 非额度（密钥 / 权限，人工修复面）
 *   4. status>=500            → 非额度（瞬时）
 *   5. status!==200           → 非额度（参数错、模型名错）
 *   6. 命中显式排除标记        → 非额度
 *   7. 命中白名单词            → 额度
 *   8. 兜底                   → 非额度（宁少拨不过拨）
 */
export function isQuotaError(result) {
  if (!result || typeof result !== "object") return false;
  const status = Number(result.status);
  if (status === 429) return true;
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


const UNAVAILABLE_KV_ROT_COUNT_KEY = "hzdv:tier2_unavail_rot_v1";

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

async function readUnavailRotCount(kv) {
  try {
    if (!kv || typeof kv.get !== "function") return 0;
    const raw = await kv.get(UNAVAILABLE_KV_ROT_COUNT_KEY);
    const n = parseInt(String(raw || "0"), 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * unavailable 后旋 tier2 指针（日切计数上限，默认 8；每请求 ≤1 put）。
 * @param {object} reqState `{ noted, enabled, rotCap }`
 */
export async function noteUnavailableFailure(env, kv, failedTarget, queue, reqState) {
  try {
    if (reqState && reqState.enabled === false) return false;
    if (reqState && reqState.noted) return false;
    if (env && String(env.TIER2_UNAVAIL_PREF_OFF || "") === "1") return false;
    if (env && String(env.TIER2_PREF_OFF || "") === "1") return false;
    if (!kv || typeof kv.put !== "function") return false;
    if (!failedTarget || typeof failedTarget !== "object") return false;
    if (Number(failedTarget.tier) !== TIER) return false;

    const rotCap = Math.max(
      1,
      Math.min(
        32,
        parseInt(String((env && env.TIER2_UNAVAIL_ROT_CAP) || "8"), 10) || 8
      )
    );
    const cur = await readUnavailRotCount(kv);
    if (cur >= rotCap) return false;

    const failedId = String(failedTarget.modelId || "").trim();
    if (!failedId) return false;

    const seq = collectTier2Identities(queue);
    if (!seq.length) return false;
    const at = seq.indexOf(failedId);
    if (at < 0) return false;
    const nextId = seq[(at + 1) % seq.length];
    if (!nextId || nextId === failedId) return false;

    const value = JSON.stringify({
      modelId: nextId,
      ts: Date.now(),
      reason: "unavail:" + failedId,
    });

    if (reqState) reqState.noted = true;
    await kv.put(TIER2_PREF_KV_KEY, value, {
      expirationTtl: ttlToUtcMidnight(),
    });
    await kv.put(UNAVAILABLE_KV_ROT_COUNT_KEY, String(cur + 1), {
      expirationTtl: ttlToUtcMidnight(),
    });
    return true;
  } catch (e) {
    try {
      console.warn("[tier2-pref] unavail put failed:", (e && e.message) || e);
    } catch (e2) {
      /* ignore */
    }
    return false;
  }
}
/* -------------------------------------------------------------- 指针读写 */

/**
 * 读指针。返回 `{ modelId, ts, reason }` 或 null。
 * fail-open：异常 / 无键 / 值损坏 ⇒ null（静默回原序，绝不抛）。
 */
export async function readTier2Preference(kv) {
  try {
    if (!kv || typeof kv.get !== "function") return null;
    const raw = await kv.get(TIER2_PREF_KV_KEY);
    if (!raw) return null;
    let obj = null;
    try {
      obj = JSON.parse(String(raw));
    } catch (e) {
      return null;
    }
    if (!obj || typeof obj !== "object") return null;
    const modelId = String(obj.modelId || "").trim();
    if (!modelId) return null;
    return {
      modelId,
      ts: Number(obj.ts) || 0,
      reason: String(obj.reason || ""),
    };
  } catch (e) {
    return null;
  }
}

/**
 * 纯函数：把队列里 tier2 的连续段前旋，使指针模型落到段首。
 *
 * - 只动 tier2 段（tier1 / tier3 的位置与内容一字不变）
 * - 段内其余成员保持相对顺序（稳定轮转）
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
  if (hit.seg.length <= 1) return queue;

  const out = queue.slice();
  const moved = out.splice(hit.seg[hit.at], 1)[0];
  out.splice(hit.seg[0], 0, moved);
  return out;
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
  try {
    if (reqState && reqState.enabled === false) return false;
    if (reqState && reqState.noted) return false;
    if (env && String(env.TIER2_PREF_OFF || "") === "1") return false;
    if (!kv || typeof kv.put !== "function") return false;
    if (!failedTarget || typeof failedTarget !== "object") return false;
    if (Number(failedTarget.tier) !== TIER) return false;

    const failedId = String(failedTarget.modelId || "").trim();
    if (!failedId) return false;

    // 原序列（未旋转）里的 tier2 候选序 ⇒ 「失败者的后继」
    const seq = collectTier2Identities(queue);
    if (!seq.length) return false;
    const at = seq.indexOf(failedId);
    if (at < 0) return false; // 失败者不在原序列 ⇒ 不写，避免写坏指针
    const nextId = seq[(at + 1) % seq.length];
    if (!nextId || nextId === failedId) return false; // 段内只有 1 个 ⇒ 无后继 ⇒ 零写

    const value = JSON.stringify({
      modelId: nextId,
      ts: Date.now(),
      reason: "quota:" + failedId,
    });

    if (reqState) reqState.noted = true;
    await kv.put(TIER2_PREF_KV_KEY, value, { expirationTtl: ttlToUtcMidnight() });
    return true;
  } catch (e) {
    try {
      console.warn("[tier2-pref] put failed:", (e && e.message) || e);
    } catch (e2) {
      /* ignore */
    }
    return false;
  }
}
