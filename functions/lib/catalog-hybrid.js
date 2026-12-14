/**
 * 目录混合检索纯函数 + D1 关键词检索（LIKE name/model + description 整句）。
 */

import {
  catalogItemPublicView,
  getCatalogItem,
  getCatalogItemsByIds,
} from "./catalog-d1.js";

export const HYBRID_MAX_QUERIES = 3;
export const HYBRID_MAX_QUERY_LEN = 100;
export const HYBRID_MAX_TERMS = 5;
export const HYBRID_BUDGET_MS = 8000;
export const HYBRID_CONCURRENCY = 2;
export const QA_GOLD_SCORE_MIN = 0.72;

const SPLIT_RE = /[\s,，、;；.。!?？/\\|]+/;

export function escapeLikePattern(s) {
  return String(s || "")
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
}

/** JSON 数组或 | / , 分隔；最多 3 条、每条 ≤100 字 */
export function parseQueriesParam(raw) {
  const out = [];
  const push = (s) => {
    const t = String(s || "").trim().slice(0, HYBRID_MAX_QUERY_LEN);
    if (t) out.push(t);
  };
  const s = raw == null ? "" : String(raw).trim();
  if (!s) return out;
  if (s.startsWith("[")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        for (const x of arr) {
          push(x);
          if (out.length >= HYBRID_MAX_QUERIES) break;
        }
        return out;
      }
    } catch (e) {
      // fall through
    }
  }
  for (const part of s.split(/[|,]/)) {
    push(part);
    if (out.length >= HYBRID_MAX_QUERIES) break;
  }
  return out;
}

/** 同义词整词替换：alias 完全匹配才展开，不做子串 */
export function buildSynonymAliasMap(synonymMap) {
  const m = new Map();
  if (!synonymMap) return m;
  for (const kind of Object.keys(synonymMap)) {
    for (const term of synonymMap[kind] || []) {
      const t = String(term || "").trim();
      if (t.length < 2) continue;
      if (!m.has(t)) m.set(t, t);
    }
  }
  return m;
}

/** 查询词扩展：标点/空白切分 + 同义词整词，禁止 2/3-gram */
export function expandQueryTerms(query, synonymMap) {
  const q = String(query || "").trim();
  if (!q) return [];
  const aliasMap = buildSynonymAliasMap(synonymMap);
  const tokens = q.split(SPLIT_RE).filter(Boolean).slice(0, HYBRID_MAX_TERMS);
  const terms = [];
  const add = (t) => {
    const x = String(t || "").trim();
    if (!x || x.length > 50) return;
    if (terms.indexOf(x) >= 0) return;
    terms.push(x);
  };
  for (const tok of tokens) {
    add(tok);
    if (aliasMap.has(tok)) add(aliasMap.get(tok));
    if (terms.length >= HYBRID_MAX_TERMS) break;
  }
  return terms.slice(0, HYBRID_MAX_TERMS);
}

export function computeHybridScore(vectorScore, matchedBy) {
  let s = Math.max(0, Number(vectorScore) || 0);
  if (matchedBy === "keyword" || matchedBy === "both") s += 0.1;
  if (matchedBy === "both") s += 0.05;
  return Math.min(1, s);
}

/**
 * 各路已按 topK 截断后合并：全局去重、算分、再截断。
 * vectorById: Map itemId -> max vector score
 * keywordIds: Set itemId
 */
export function mergeHybridRanked(vectorById, keywordIds, topK) {
  const ids = new Set();
  if (vectorById) {
    for (const k of vectorById.keys()) ids.add(k);
  }
  if (keywordIds) {
    for (const k of keywordIds) ids.add(k);
  }
  const ranked = [];
  for (const id of ids) {
    const v = (vectorById && vectorById.get(id)) || 0;
    const hasV = vectorById && vectorById.has(id);
    const hasK = keywordIds && keywordIds.has(id);
    const matched_by =
      hasV && hasK ? "both" : hasK ? "keyword" : hasV ? "vector" : "keyword";
    ranked.push({
      id,
      score: computeHybridScore(v, matched_by),
      matched_by,
      vectorScore: v,
    });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      b.vectorScore - a.vectorScore ||
      String(a.id).localeCompare(String(b.id))
  );
  const k = Math.min(20, Math.max(1, Number(topK) || 5));
  return ranked.slice(0, k);
}

/** 内存关键词匹配（测试 / 回退） */
export function keywordMatchItems(items, { terms, fullQuery, kind }) {
  const keywordIds = new Set();
  const fk = kind || null;
  const list = Array.isArray(items) ? items : [];
  for (const row of list) {
    if (!row || Number(row.is_active) === 0) continue;
    if (fk && row.kind !== fk) continue;
    let hit = false;
    const nm = (row.name || "") + "\n" + (row.model || "");
    for (const term of terms || []) {
      if (term && nm.includes(term)) {
        hit = true;
        break;
      }
    }
    if (!hit && fullQuery) {
      const desc = String(row.description || "");
      if (desc.includes(fullQuery)) hit = true;
    }
    if (hit) keywordIds.add(String(row.id));
  }
  return keywordIds;
}

export async function keywordSearchCatalogD1(d1, { terms, fullQuery, kind, limit }) {
  const keywordIds = new Set();
  if (!d1) return keywordIds;
  const lim = Math.min(40, Math.max(1, Number(limit) || 20));
  const runLike = async (sql, binds) => {
    const rs = await d1.prepare(sql).bind(...binds).all();
    for (const r of (rs && rs.results) || []) {
      keywordIds.add(String(r.id));
    }
  };
  for (const term of terms || []) {
    if (!term) continue;
    const pat = "%" + escapeLikePattern(term) + "%";
    let sql =
      `SELECT id FROM catalog_items WHERE is_active = 1 AND (name LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\')`;
    const binds = [pat, pat];
    if (kind) {
      sql += ` AND kind = ?`;
      binds.push(kind);
    }
    sql += ` LIMIT ?`;
    binds.push(lim);
    await runLike(sql, binds);
  }
  if (fullQuery) {
    const pat = "%" + escapeLikePattern(fullQuery) + "%";
    let sql = `SELECT id FROM catalog_items WHERE is_active = 1 AND description LIKE ? ESCAPE '\\'`;
    const binds = [pat];
    if (kind) {
      sql += ` AND kind = ?`;
      binds.push(kind);
    }
    sql += ` LIMIT ?`;
    binds.push(lim);
    await runLike(sql, binds);
  }
  return keywordIds;
}

export function budgetExpired(startedAt, budgetMs) {
  return Date.now() - startedAt >= (budgetMs || HYBRID_BUDGET_MS);
}

/** 限制并发 */
export async function mapPool(items, limit, fn) {
  const list = Array.isArray(items) ? items : [];
  const n = Math.max(1, limit || 1);
  const results = new Array(list.length);
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const idx = i++;
      results[idx] = await fn(list[idx], idx);
    }
  }
  const workers = [];
  for (let w = 0; w < Math.min(n, list.length); w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/**
 * 混合检索编排（vector 由调用方注入 queryVectorsFn）。
 */
export async function runHybridCatalogSearch(opts) {
  const {
    env,
    d1,
    queries,
    filterKind,
    topK,
    synonymMap,
    deep,
    queryVectorsFn,
    getCatalogItemFn,
    getCatalogItemsByIdsFn,
    keywordFn,
    budgetMs,
  } = opts;
  const started = opts.startedAt || Date.now();
  const budget = budgetMs || HYBRID_BUDGET_MS;
  const qList = (queries || []).slice(0, HYBRID_MAX_QUERIES);
  const vectorById = new Map();
  const keywordIds = new Set();
  const debug = {
    vectorHits: 0,
    keywordHits: 0,
    queries: qList.length,
    ms: 0,
    vectorMs: 0,
    keywordMs: 0,
    itemMs: 0,
  };
  let degraded = false;

  const perQueryTasks = qList.map((query, queryIndex) => async () => {
    if (budgetExpired(started, budget)) {
      degraded = true;
      return;
    }
    const terms = expandQueryTerms(query, synonymMap);
    if (typeof queryVectorsFn === "function") {
      const v0 = Date.now();
      const result = await queryVectorsFn(env, query, { topK, kind: filterKind });
      debug.vectorMs += Date.now() - v0;
      for (const m of (result && result.matches) || []) {
        const md = m.metadata || {};
        const itemId = String(md.item_id || "").trim();
        if (!itemId || Number(md.is_active) === 0) continue;
        if (filterKind && md.kind !== filterKind) continue;
        const sc = Number(m.score) || 0;
        const prev = vectorById.get(itemId) || 0;
        if (sc > prev) vectorById.set(itemId, sc);
      }
    }
    if (budgetExpired(started, budget)) {
      degraded = true;
      return;
    }
    if (typeof keywordFn === "function") {
      const k0 = Date.now();
      const kw = await keywordFn(d1, {
        terms,
        fullQuery: query,
        kind: filterKind,
        limit: topK * 3,
      });
      debug.keywordMs += Date.now() - k0;
      for (const id of kw) keywordIds.add(id);
    }
  });

  await mapPool(perQueryTasks, HYBRID_CONCURRENCY, (fn) => fn());

  debug.vectorHits = vectorById.size;
  debug.keywordHits = keywordIds.size;
  debug.ms = Date.now() - started;
  if (budgetExpired(started, budget)) degraded = true;

  const merged = mergeHybridRanked(vectorById, keywordIds, topK);
  const items = [];
  const idList = merged.map((row) => row.id);
  const itemLoad0 = Date.now();
  let byId = new Map();
  if (typeof getCatalogItemsByIdsFn === "function") {
    const loaded = await getCatalogItemsByIdsFn(idList);
    for (const r of loaded) byId.set(String(r.id), r);
  } else if (typeof getCatalogItemFn === "function") {
    for (const row of merged) {
      const r = await getCatalogItemFn(row.id);
      if (r) byId.set(String(r.id), r);
    }
  } else {
    const loaded = await getCatalogItemsByIds(d1, idList);
    for (const r of loaded) byId.set(String(r.id), r);
  }
  debug.itemMs += Date.now() - itemLoad0;
  for (const row of merged) {
    const r = byId.get(String(row.id));
    if (!r || Number(r.is_active) === 0) continue;
    items.push({
      score: row.score,
      matched_by: row.matched_by,
      ...catalogItemPublicView(r),
    });
  }

  return {
    items,
    degraded,
    debug,
    model: null,
    deep: !!deep,
  };
}

export async function pickBestQaGoldAcrossQueries(env, d1, queries, tryQaGoldFn, { deep }) {
  const list = deep ? queries : (queries || []).slice(0, 2);
  let best = null;
  let bestIndex = -1;
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    const hit = await tryQaGoldFn(env, d1, q);
    if (!hit || (hit.score || 0) < QA_GOLD_SCORE_MIN) continue;
    if (!best || (hit.score || 0) > (best.score || 0)) {
      best = hit;
      bestIndex = i;
    }
  }
  if (!best) return null;
  return {
    ...best,
    gold_query: list[bestIndex],
    gold_query_index: bestIndex,
  };
}