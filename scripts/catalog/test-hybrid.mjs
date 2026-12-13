/**
 * catalog-hybrid 单元测试（mock items，不连 D1 / Vectorize）
 */
import {
  parseQueriesParam,
  expandQueryTerms,
  mergeHybridRanked,
  computeHybridScore,
  keywordMatchItems,
  escapeLikePattern,
  HYBRID_MAX_QUERIES,
  HYBRID_BUDGET_MS,
  mapPool,
  budgetExpired,
  runHybridCatalogSearch,
} from "../../functions/lib/catalog-hybrid.js";

const mockItems = [
  {
    id: "a1",
    kind: "product",
    name: "智能阀门 A",
    model: "SV-100",
    description: "工业阀门",
    is_active: 1,
  },
  {
    id: "a2",
    kind: "product",
    name: "流量计",
    model: "FM-200",
    description: "高精度流量测量整机说明",
    is_active: 1,
  },
  {
    id: "b1",
    kind: "solution",
    name: "装配线方案",
    model: "",
    description: "交钥匙产线",
    is_active: 1,
  },
];

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assert failed");
}

// queries>3 截断
const many = parseQueriesParam(
  JSON.stringify(["q1", "q2", "q3", "q4", "q5"])
);
assert(many.length === HYBRID_MAX_QUERIES, "queries truncate");

// 去重 + both
const vMap = new Map([
  ["a1", 0.82],
  ["a2", 0.91],
]);
const kw = keywordMatchItems(mockItems, {
  terms: ["阀门"],
  fullQuery: "阀门",
  kind: "product",
});
assert(kw.has("a1"), "keyword hit");
const merged = mergeHybridRanked(vMap, kw, 5);
const a1 = merged.find((x) => x.id === "a1");
assert(a1 && a1.matched_by === "both", "both");
assert(a1.score === computeHybridScore(0.82, "both"), "both score");

// 低分 keyword 不挤掉高分 vector
const vOnly = new Map([["a2", 0.92]]);
const kwLow = new Set(["a1"]);
const ranked = mergeHybridRanked(vOnly, kwLow, 2);
assert(ranked[0].id === "a2", "vector wins");

// ESCAPE
assert(escapeLikePattern("100%_x").includes("\\%"), "escape percent");

// 8s 预算 degraded 标记（纯函数）
const t0 = Date.now() - HYBRID_BUDGET_MS - 1;
assert(budgetExpired(t0, HYBRID_BUDGET_MS), "budget expired");

// gold_query_index 逻辑（mock 选最高分）
const scores = [
  { score: 0.7, q: "a", i: 0 },
  { score: 0.8, q: "b", i: 1 },
];
let best = null;
let bestIndex = -1;
for (const row of scores) {
  if (row.score >= 0.72 && (!best || row.score > best.score)) {
    best = row;
    bestIndex = row.i;
  }
}
assert(bestIndex === 1, "gold_query_index");

// 并发池冒烟
const order = [];
await mapPool([1, 2, 3, 4], 2, async (x) => {
  order.push(x);
});
assert(order.length === 4, "pool");

// 单 q 路径：无 queries 参数时不应解析出 hybrid 列表
assert(parseQueriesParam(null).length === 0, "no queries");
assert(parseQueriesParam("").length === 0, "empty queries");

// 同义词整词（无子串爆炸）
const terms = expandQueryTerms("阀门", {
  product: ["阀门", "产品"],
  solution: [],
  case: [],
  service: [],
});
assert(terms.includes("阀门"), "expand term");

const degradedRun = await runHybridCatalogSearch({
  env: {},
  d1: null,
  queries: ["timeout-q"],
  topK: 3,
  synonymMap: {},
  startedAt: Date.now() - HYBRID_BUDGET_MS - 50,
  budgetMs: HYBRID_BUDGET_MS,
  queryVectorsFn: async () => ({ matches: [] }),
  keywordFn: async () => new Set(),
  getCatalogItemFn: async () => null,
});
assert(degradedRun.degraded === true, "hybrid degraded flag");

console.log("test-hybrid.mjs OK", { merged: merged.length, ranked0: ranked[0].id });