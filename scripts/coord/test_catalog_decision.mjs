import {
  decideCatalogAction,
  attachCatalogDecision,
  DEFAULT_DIRECT_SCORE,
} from "../../functions/lib/catalog-decision.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(decideCatalogAction({ mode: "qa_gold", count: 1 }) === "gold");
assert(decideCatalogAction({ mode: "vector", count: 0 }) === "empty");
assert(
  decideCatalogAction({ mode: "hybrid", count: 2, topScore: 0.56 }) === "direct"
);
assert(
  decideCatalogAction({ mode: "hybrid", count: 2, topScore: 0.54 }) === "chat"
);
assert(
  decideCatalogAction({
    mode: "vector",
    count: 1,
    topScore: 0.6,
    directScore: 0.7,
  }) === "chat"
);
assert(
  decideCatalogAction({
    mode: "vector",
    count: 1,
    topScore: 0.8,
    directScore: 0.7,
  }) === "direct"
);

const shuffled = attachCatalogDecision(
  {
    mode: "hybrid",
    items: [
      { id: "b", score: 0.4 },
      { id: "a", score: 0.72 },
    ],
  },
  0.55
);
assert(shuffled.top_score === 0.72);
assert(shuffled.suggest_action === "direct");

const empty = attachCatalogDecision({ mode: "vector", items: [] }, 0.55);
assert(empty.top_score === 0);
assert(empty.suggest_action === "empty");

const gold = attachCatalogDecision({ mode: "qa_gold", score: 0.81, items: [] });
assert(gold.suggest_action === "gold");

console.log("test_catalog_decision.mjs OK", { default: DEFAULT_DIRECT_SCORE });