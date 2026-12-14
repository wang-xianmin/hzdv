/**
 * 产品目录公开读（主展区 / Agent 检索）
 *
 * GET /api/catalog-public?id=           单条（仅启用）
 * GET /api/catalog-public?kind=solution  列表（仅启用）
 * GET /api/catalog-public?browse=1       浏览列表（D1，不走向量）
 * GET /api/catalog-public?q=&kind=&topK=  向量检索 + 条目详情；无命中/失败时对「有什么产品」类问句回退 D1 列表
 *
 * 若存在人工纠错回灌的黄金答（Vectorize source=qa_gold），优先返回 mode=qa_gold。
 */

import { ensureAllD1Tables } from "../lib/d1-schema.js";
import { pickD1Binding } from "../lib/cloudflare-bindings.js";
import {
  catalogItemPublicView,
  getCatalogItem,
  getCatalogItemsByIds,
  listActiveCatalogPage,
} from "../lib/catalog-d1.js";
import {
  queryCatalogVectors,
  queryQaGoldVectors,
} from "../lib/catalog-vectorize.js";
import { getQaGold } from "../lib/agent-qa-d1.js";
import {
  isBrowseCatalogQuery,
  detectCatalogKind,
} from "../lib/catalog-query-intent.js";
import {
  builtInCatalogSynonymMap,
  readCatalogSynonymMap,
} from "../lib/catalog-synonyms-read.js";
import {
  parseQueriesParam,
  runHybridCatalogSearch,
  pickBestQaGoldAcrossQueries,
  keywordSearchCatalogD1,
  HYBRID_BUDGET_MS,
} from "../lib/catalog-hybrid.js";
import { attachCatalogDecision } from "../lib/catalog-decision.js";

/** 黄金问答命中阈值（cosine；越高越严） */
const QA_GOLD_SCORE_MIN = 0.72;

/** 公开 API 同义词模块缓存（读路径无 ensure） */
const PUBLIC_SYNONYM_TTL_MS = 60_000;
let publicSynonymCache = { map: null, at: 0 };

export function isD1SchemaMissing(err) {
  const msg = String((err && err.message) || err || "").toLowerCase();
  return msg.includes("no such table");
}

export function catalogSchemaNotReadyResponse() {
  return jsonResponse(
    {
      success: false,
      error: "目录数据库未初始化",
      hint: "请先调用 GET /api/d1-init，或 GET /api/catalog-public?ensure=1 完成建表",
    },
    503
  );
}

export async function loadPublicSynonymMap(d1, opts) {
  const bypassCache = !!(opts && opts.bypassCache);
  const now = Date.now();
  if (
    !bypassCache &&
    publicSynonymCache.map != null &&
    now - publicSynonymCache.at < PUBLIC_SYNONYM_TTL_MS
  ) {
    return { map: publicSynonymCache.map, ms: 0, cached: true };
  }
  const t0 = Date.now();
  let map;
  try {
    map = await readCatalogSynonymMap(d1);
  } catch (e) {
    if (isD1SchemaMissing(e)) throw e;
    map = builtInCatalogSynonymMap();
  }
  if (!bypassCache) {
    publicSynonymCache = { map, at: now };
  }
  return { map, ms: Date.now() - t0, cached: false, bypassed: bypassCache };
}

function buildPublicDebug(phases, extra) {
  return {
    ensureMs: phases.ensureMs || 0,
    synonymMs: phases.synonymMs || 0,
    vectorMs: phases.vectorMs || 0,
    keywordMs: phases.keywordMs || 0,
    itemMs: phases.itemMs || 0,
    totalMs: phases.totalMs || 0,
    ...(extra || {}),
  };
}

/** 测试用：清同义词模块缓存 */
export function _resetPublicSynonymCacheForTests() {
  publicSynonymCache = { map: null, at: 0 };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=60",
      "Access-Control-Allow-Origin": "*",
    },
  });
}

/** catalog_items 尚无 service kind：检索过滤时忽略 */
function catalogFilterKind(kind) {
  if (!kind || kind === "service") return null;
  return kind;
}

function parseDirectScore(url) {
  const raw = url.searchParams.get("direct_score");
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function catalogJson(body, directScore, status) {
  return jsonResponse(attachCatalogDecision(body, directScore), status || 200);
}

async function listActivePublic(d1, kind, limit, phases) {
  const fk = catalogFilterKind(kind);
  const lim = Math.min(20, Math.max(1, Number(limit) || 10));
  const t0 = Date.now();
  const items = await listActiveCatalogPage(d1, { kind: fk, limit: lim });
  if (phases) phases.itemMs += Date.now() - t0;
  return items.map(catalogItemPublicView);
}

async function vectorMatchesToRanked(d1, matches, filterKind, phases) {
  const seen = new Set();
  const ids = [];
  const scores = new Map();
  for (const m of matches || []) {
    const md = m.metadata || {};
    const itemId = String(md.item_id || "").trim();
    if (!itemId || seen.has(itemId)) continue;
    if (Number(md.is_active) === 0) continue;
    if (filterKind && md.kind !== filterKind) continue;
    seen.add(itemId);
    ids.push(itemId);
    scores.set(itemId, m.score);
  }
  const t0 = Date.now();
  const rows = await getCatalogItemsByIds(d1, ids);
  if (phases) phases.itemMs += Date.now() - t0;
  const ranked = [];
  for (const id of ids) {
    const row = rows.find((r) => String(r.id) === id);
    if (!row || Number(row.is_active) === 0) continue;
    ranked.push({ score: scores.get(id), ...catalogItemPublicView(row) });
  }
  return ranked;
}

async function tryQaGold(env, d1, q, phases) {
  try {
    const result = await queryQaGoldVectors(env, q, { topK: 3 });
    const matches = result.matches || [];
    let best = null;
    for (const m of matches) {
      const md = m.metadata || {};
      if (Number(md.is_active) === 0) continue;
      const goldId = String(md.gold_id || "").trim();
      if (!goldId) continue;
      if (best == null || (m.score || 0) > (best.score || 0)) {
        best = { score: m.score, goldId, md };
      }
    }
    if (!best || (best.score || 0) < QA_GOLD_SCORE_MIN) return null;
    const gold = await getQaGold(d1, best.goldId);
    if (!gold || !gold.is_active) return null;

    const t0 = Date.now();
    const loaded = await getCatalogItemsByIds(d1, gold.bind_item_ids || []);
    const items = loaded
      .filter((row) => Number(row.is_active) !== 0)
      .map(catalogItemPublicView);
    if (phases) phases.itemMs += Date.now() - t0;

    return {
      success: true,
      query: q,
      mode: "qa_gold",
      model: result.model,
      score: best.score,
      gold: {
        id: gold.id,
        category: gold.category,
        answer_kind: gold.answer_kind,
        reply_text: gold.reply_text || "",
        bind_item_ids: gold.bind_item_ids || [],
      },
      items,
    };
  } catch (e) {
    return null;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  try {
    return await onRequestCatalogPublic(context);
  } catch (e) {
    if (isD1SchemaMissing(e)) return catalogSchemaNotReadyResponse();
    return jsonResponse({ success: false, error: String(e.message || e) }, 500);
  }
}

async function onRequestCatalogPublic(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      },
    });
  }
  if (request.method !== "GET") {
    return jsonResponse({ success: false, error: "Method not allowed" }, 405);
  }

  const d1 = pickD1Binding(env);
  if (!d1) {
    return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  }
  const url = new URL(request.url);
  const reqStarted = Date.now();
  const phases = {
    ensureMs: 0,
    synonymMs: 0,
    vectorMs: 0,
    keywordMs: 0,
    itemMs: 0,
  };
  const wantEnsure = url.searchParams.get("ensure") === "1";
  if (wantEnsure) {
    const e0 = Date.now();
    await ensureAllD1Tables(d1);
    phases.ensureMs = Date.now() - e0;
  }
  const directScore = parseDirectScore(url);
  const id = String(url.searchParams.get("id") || "").trim();
  const q = String(
    url.searchParams.get("q") || url.searchParams.get("query") || ""
  ).trim();
  let kind = String(url.searchParams.get("kind") || "").trim() || null;
  const topK = Math.min(
    20,
    Math.max(1, Number(url.searchParams.get("topK")) || 5)
  );
  const browse =
    url.searchParams.get("browse") === "1" ||
    url.searchParams.get("mode") === "browse";
  const skipGold = url.searchParams.get("skip_gold") === "1";
  const deepGold = url.searchParams.get("deep") === "1";
  const wantDebug = url.searchParams.get("debug") === "1";
  const queriesRaw = url.searchParams.get("queries");
  const modeParam = String(url.searchParams.get("mode") || "").trim();
  let hybridQueries = parseQueriesParam(queriesRaw);
  if (!hybridQueries.length && modeParam === "hybrid" && q) {
    hybridQueries = [String(q).trim().slice(0, 100)];
  }
  const useHybrid =
    hybridQueries.length > 0 &&
    ((queriesRaw != null && String(queriesRaw).trim() !== "") ||
      modeParam === "hybrid");

  if (url.searchParams.get("synonyms") === "1") {
    const syn = await loadPublicSynonymMap(d1, { bypassCache: true });
    phases.synonymMs = syn.ms;
    phases.totalMs = Date.now() - reqStarted;
    const body = { success: true, synonyms: syn.map };
    if (wantDebug) body.debug = buildPublicDebug(phases);
    return jsonResponse(body);
  }

  const synLoad = await loadPublicSynonymMap(d1);
  phases.synonymMs = synLoad.ms;
  const synonymMap = synLoad.map;

  // 未显式传 kind 时，从问句推断（问「产品」则不混入方案/案例）
  if (!kind && q) {
    kind = detectCatalogKind(q, synonymMap);
  }

  if (id) {
    const item = await getCatalogItem(d1, id);
    if (!item || Number(item.is_active) === 0) {
      return jsonResponse({ success: false, error: "未找到" }, 404);
    }
    return jsonResponse({ success: true, item: catalogItemPublicView(item) });
  }

  if (useHybrid && !browse) {
    if (!kind && hybridQueries[0]) {
      kind = detectCatalogKind(hybridQueries[0], synonymMap);
    }
    const filterKindHybrid = catalogFilterKind(kind);

    if (!skipGold) {
      const goldHit = await pickBestQaGoldAcrossQueries(
        env,
        d1,
        hybridQueries,
        (e, d, q) => tryQaGold(e, d, q, phases),
        { deep: deepGold }
      );
      if (goldHit) {
        phases.totalMs = Date.now() - reqStarted;
        const body = {
          ...goldHit,
          queries: hybridQueries,
          gold_query: goldHit.gold_query,
          gold_query_index: goldHit.gold_query_index,
        };
        if (wantDebug) body.debug = buildPublicDebug(phases);
        return catalogJson(body, directScore);
      }
    }

    const startedAt = Date.now();
    const hybrid = await runHybridCatalogSearch({
      env,
      d1,
      queries: hybridQueries,
      filterKind: filterKindHybrid,
      topK,
      synonymMap,
      deep: deepGold,
      startedAt,
      budgetMs: HYBRID_BUDGET_MS,
      queryVectorsFn: async (e, query, o) =>
        queryCatalogVectors(e, query, {
          topK: o.topK,
          kind: o.kind,
        }),
      keywordFn: keywordSearchCatalogD1,
      getCatalogItemsByIdsFn: (ids) => getCatalogItemsByIds(d1, ids),
    });

    phases.vectorMs += hybrid.debug && hybrid.debug.vectorMs ? hybrid.debug.vectorMs : 0;
    phases.keywordMs +=
      hybrid.debug && hybrid.debug.keywordMs ? hybrid.debug.keywordMs : 0;
    phases.itemMs += hybrid.debug && hybrid.debug.itemMs ? hybrid.debug.itemMs : 0;
    phases.totalMs = Date.now() - reqStarted;

    const payload = {
      success: true,
      mode: "hybrid",
      queries: hybridQueries,
      items: hybrid.items,
      degraded: hybrid.degraded || undefined,
    };
    if (hybrid.model) payload.model = hybrid.model;
    if (wantDebug) {
      payload.debug = buildPublicDebug(phases, hybrid.debug);
    }
    return catalogJson(payload, directScore);
  }

  // 自然语言问：先查人工纠错标准答
  if (q && !browse && !skipGold) {
    const goldHit = await tryQaGold(env, d1, q, phases);
    if (goldHit) {
      phases.totalMs = Date.now() - reqStarted;
      if (wantDebug) goldHit.debug = buildPublicDebug(phases);
      return catalogJson(goldHit, directScore);
    }
  }

  const filterKind = catalogFilterKind(kind);

  // 浏览模式：直接 D1 列表（「你们有什么产品」）
  if (browse) {
    const items = await listActivePublic(d1, filterKind, topK, phases);
    phases.totalMs = Date.now() - reqStarted;
    const body = {
      success: true,
      mode: "browse",
      items,
    };
    if (wantDebug) body.debug = buildPublicDebug(phases);
    return jsonResponse(body);
  }

  if (q) {
    const wantBrowse = isBrowseCatalogQuery(q, synonymMap);
    // 泛问：优先尝试向量；空/失败则 D1 列表，避免空手
    if (wantBrowse) {
      try {
        const v0 = Date.now();
        const result = await queryCatalogVectors(env, q, {
          topK,
          kind: filterKind,
        });
        phases.vectorMs += Date.now() - v0;
        const ranked = await vectorMatchesToRanked(
          d1,
          result.matches || [],
          filterKind,
          phases
        );
        if (ranked.length) {
          phases.totalMs = Date.now() - reqStarted;
          const body = {
            success: true,
            query: q,
            mode: "vector",
            model: result.model,
            items: ranked,
          };
          if (wantDebug) body.debug = buildPublicDebug(phases);
          return catalogJson(body, directScore);
        }
      } catch (e) {
        // fall through to D1 browse
      }
      const items = await listActivePublic(d1, filterKind, topK, phases);
      phases.totalMs = Date.now() - reqStarted;
      const body = {
        success: true,
        query: q,
        mode: "browse_fallback",
        items,
      };
      if (wantDebug) body.debug = buildPublicDebug(phases);
      return jsonResponse(body);
    }

    try {
      const v0 = Date.now();
      const result = await queryCatalogVectors(env, q, {
        topK,
        kind: filterKind,
      });
      phases.vectorMs += Date.now() - v0;
      const items = await vectorMatchesToRanked(
        d1,
        result.matches || [],
        filterKind,
        phases
      );
      phases.totalMs = Date.now() - reqStarted;
      const body = {
        success: true,
        query: q,
        mode: "vector",
        model: result.model,
        items,
      };
      if (wantDebug) body.debug = buildPublicDebug(phases);
      return catalogJson(body, directScore);
    } catch (e) {
      phases.totalMs = Date.now() - reqStarted;
      const body = {
        success: false,
        error: String(e.message || e),
        items: [],
      };
      if (wantDebug) body.debug = buildPublicDebug(phases);
      return jsonResponse(body);
    }
  }

  const items = await listActivePublic(d1, filterKind, topK, phases);
  phases.totalMs = Date.now() - reqStarted;
  const tail = {
    success: true,
    mode: "browse",
    items,
  };
  if (wantDebug) tail.debug = buildPublicDebug(phases);
  return jsonResponse(tail);
}
