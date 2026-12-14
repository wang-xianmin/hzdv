import assert from "node:assert/strict";
import {
  listActiveCatalogPage,
  getCatalogItemsByIds,
} from "../../functions/lib/catalog-d1.js";
import {
  loadPublicSynonymMap,
  _resetPublicSynonymCacheForTests,
  isD1SchemaMissing,
  onRequest,
} from "../../functions/api/catalog-public.js";
import { runHybridCatalogSearch } from "../../functions/lib/catalog-hybrid.js";
function createCountingD1() {
  let queries = 0;
  const d1 = {
    prepare(sql) {
      const s = String(sql);
      const execAll = async (args) => {
        queries += 1;
        if (s.includes("FROM catalog_items") && s.includes("LIMIT")) {
                const n = Math.min(20, Number(args[args.length - 1]) || 10);
                const results = [];
                for (let i = 0; i < n; i++) {
                  results.push({
                    id: `i${i}`,
                    kind: "product",
                    name: `N${i}`,
                    model: "",
                    specs: "",
                    description: "",
                    cover_r2_key: "",
                    is_active: 1,
                    sort_order: i,
                    extra_json: "{}",
                    created_at: 1,
                    updated_at: 1,
                  });
                }
                return { results };
              }
              if (s.includes("FROM catalog_items") && s.includes(" IN ")) {
                return {
                  results: args.map((id) => ({
                    id: String(id),
                    kind: "product",
                    name: "x",
                    model: "",
                    specs: "",
                    description: "",
                    cover_r2_key: "",
                    is_active: 1,
                    sort_order: 0,
                    extra_json: "{}",
                    created_at: 1,
                    updated_at: 1,
                  })),
                };
              }
              if (s.includes("FROM catalog_media")) {
                return { results: [] };
              }
              if (s.includes("FROM catalog_synonyms")) {
                return {
                  results: [
                    {
                      canonical: "product",
                      aliases_json: '["产品"]',
                    },
                  ],
                };
              }
        return { results: [] };
      };
      return {
        bind(...args) {
          return {
            all: () => execAll(args),
            first: async () => {
              queries += 1;
              return null;
            },
            run: async () => {
              queries += 1;
              return {};
            },
          };
        },
        all: () => execAll([]),
        first: async () => {
          queries += 1;
          return null;
        },
        run: async () => {
          queries += 1;
          return {};
        },
      };
    },
    get queryCount() {
      return queries;
    },
    resetCount() {
      queries = 0;
    },
  };
  return d1;
}

const d1 = createCountingD1();
await listActiveCatalogPage(d1, { kind: "product", limit: 20 });
assert.equal(d1.queryCount, 2, "browse page: 1 items + 1 media");

d1.resetCount();
await getCatalogItemsByIds(d1, []);
assert.equal(d1.queryCount, 0, "empty ids: no queries");

d1.resetCount();
const ids = [];
for (let i = 0; i < 20; i++) ids.push(`id${i}`);
await getCatalogItemsByIds(d1, ids);
assert(d1.queryCount <= 4, "20 ids item+media chunked <=2 each");
assert(d1.queryCount >= 2, "20 ids at least item+media");

_resetPublicSynonymCacheForTests();
d1.resetCount();
await loadPublicSynonymMap(d1);
const first = d1.queryCount;
assert(first >= 1, "synonym first load hits D1");
d1.resetCount();
const syn2 = await loadPublicSynonymMap(d1);
assert.equal(syn2.cached, true);
assert.equal(d1.queryCount, 0, "synonym second load cached");

d1.resetCount();
const synBypass = await loadPublicSynonymMap(d1, { bypassCache: true });
assert.equal(synBypass.bypassed, true);
assert.equal(synBypass.cached, false);
assert(d1.queryCount >= 1, "synonyms bypassCache still hits D1");

assert(isD1SchemaMissing(new Error("no such table: catalog_items")));

const noTableErr = new Error("D1_ERROR: no such table: catalog_items");
const noTableD1 = {
  prepare() {
    return {
      bind() {
        return {
          all: async () => {
            throw noTableErr;
          },
          first: async () => {
            throw noTableErr;
          },
        };
      },
    };
  },
};
const res503 = await onRequest({
  request: new Request("https://example.com/api/catalog-public?browse=1"),
  env: { DB: noTableD1 },
});
assert.equal(res503.status, 503);
const body503 = await res503.json();
assert.equal(body503.success, false);
assert(body503.hint && body503.hint.includes("d1-init"));

_resetPublicSynonymCacheForTests();
const warmD1 = createCountingD1();
await loadPublicSynonymMap(warmD1);
warmD1.resetCount();
await loadPublicSynonymMap(warmD1, { bypassCache: true });
assert(warmD1.queryCount >= 1, "warm cache + bypass must re-query");

const hybridD1 = createCountingD1();
const hitIds = [];
for (let i = 0; i < 20; i++) hitIds.push(`h${i}`);
await runHybridCatalogSearch({
  env: {},
  d1: hybridD1,
  queries: ["阀门"],
  filterKind: null,
  topK: 20,
  synonymMap: { product: ["阀门"] },
  queryVectorsFn: async () => ({
    matches: hitIds.map((id, idx) => ({
      score: 0.9 - idx * 0.01,
      metadata: { item_id: id, is_active: 1, kind: "product" },
    })),
  }),
  keywordFn: async () => new Set(),
  getCatalogItemsByIdsFn: (ids) => getCatalogItemsByIds(hybridD1, ids),
});
assert(hybridD1.queryCount <= 4, "hybrid 20 hits batch item+media");
assert(hybridD1.queryCount >= 2, "hybrid 20 hits at least 2 queries");

console.log("test_catalog_public_query_budget.mjs OK");