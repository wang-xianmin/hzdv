/**
 * 第二梯队撤档（withdrawn）与队列工具；额度/不可用判别见 model-health.js。
 */

/** 已废弃指针键（仅迁移/删除，不再读写 modelId 指针） */
const LEGACY_TIER2_PREF_KV_KEY = "hzdv:llm_tier2_pref_v1";

export const TIER2_WITHDRAWN_KV_KEY = "hzdv:llm_tier2_withdrawn_v1";

export const TIER2_WITHDRAWN_MAX = 50;
export const TIER2_WITHDRAWN_TTL_SEC = 86400;

const TIER = 2;

export {
  isQuotaError,
  isTransientRateLimit,
  isModelUnavailable,
  hasQuotaHardMarker,
  collectHaystack,
} from "./model-health.js";

function rowOf(item) {
  if (!item || typeof item !== "object") return null;
  if (item.target && typeof item.target === "object") return item.target;
  return item;
}

export function tierOf(item) {
  const row = rowOf(item);
  if (!row) return 0;
  return Number(row.tier) || 0;
}

export function identOf(item) {
  const row = rowOf(item);
  if (!row) return "";
  return String(row.modelId || "").trim();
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

/** 指针键已废弃：读后删除（含迁移 withdrawn） */
export async function purgeLegacyTier2PrefKv(kv) {
  if (!kv || typeof kv.delete !== "function") return false;
  try {
    await kv.delete(LEGACY_TIER2_PREF_KV_KEY);
    return true;
  } catch (e) {
    return false;
  }
}

async function readWithdrawnIdsArray(kv) {
  const empty = [];
  try {
    if (!kv || typeof kv.get !== "function") return empty;
    let fromNew = [];
    const rawNew = await kv.get(TIER2_WITHDRAWN_KV_KEY);
    if (rawNew) {
      const obj = JSON.parse(String(rawNew));
      fromNew = normalizeWithdrawnIds(obj && obj.withdrawnIds);
    }
    const rawLegacy = await kv.get(LEGACY_TIER2_PREF_KV_KEY);
    if (rawLegacy) {
      const legacy = JSON.parse(String(rawLegacy));
      const legacyIds = normalizeWithdrawnIds(legacy && legacy.withdrawnIds);
      if (legacyIds.length) {
        const merged = normalizeWithdrawnIds(fromNew.concat(legacyIds));
        await writeWithdrawnIds(kv, merged, { skipPurge: true });
        fromNew = merged;
      }
    }
    await purgeLegacyTier2PrefKv(kv);
    return fromNew;
  } catch (e) {
    /* fail-open */
  }
  return empty;
}

async function writeWithdrawnIds(kv, withdrawnIds, opts) {
  if (!kv || typeof kv.put !== "function") return false;
  const payload = { withdrawnIds: normalizeWithdrawnIds(withdrawnIds), ts: Date.now() };
  await kv.put(TIER2_WITHDRAWN_KV_KEY, JSON.stringify(payload), {
    expirationTtl: TIER2_WITHDRAWN_TTL_SEC,
  });
  if (!opts || !opts.skipPurge) {
    await purgeLegacyTier2PrefKv(kv);
  }
  return true;
}

/** 已撤档 tier2 模型集合（24h KV；fail-open 为空） */
export async function readTier2WithdrawnIds(kv) {
  const ids = await readWithdrawnIdsArray(kv);
  return new Set(ids);
}

/** 404 unavailable：将 tier2 模型记入撤档列表 */
export async function noteTier2ModelWithdrawn(kv, modelId) {
  const id = String(modelId || "").trim();
  if (!id) return false;
  const cur = await readWithdrawnIdsArray(kv);
  return writeWithdrawnIds(kv, trimWithdrawnIds(cur, id));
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

/** FIX8-C：瞬时限流说明（不写 KV） */
export function formatThrottledNote(uiLang, failedLabel) {
  const name = failedLabel || "?";
  return uiLang === "en"
    ? "Rate limited (429, transient): " + name + " — try next candidate this turn"
    : "被限流(429，瞬时)：" + name + " — 本轮回换候选";
}