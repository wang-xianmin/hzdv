import {
  shouldClearWebForPlan,
  shouldUseLowConfPrefix,
  formatCatalogCandidatesCtx,
} from "../../agent/functions/lib/catalog-candidates-ctx.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(shouldClearWebForPlan({ need: "catalog" }) === true);
assert(shouldClearWebForPlan({ need: "web" }) === false);
assert(shouldClearWebForPlan(null) === false);

assert(
  shouldUseLowConfPrefix("hit", [{ above_threshold: true }]) === false
);
assert(
  shouldUseLowConfPrefix("hit", [{ above_threshold: false }]) === true
);
assert(shouldUseLowConfPrefix("low_confidence", []) === true);

const hitCtx = formatCatalogCandidatesCtx(
  [{ rank: 1, score: 0.9, name: "A", above_threshold: true }],
  "hit",
  "zh"
);
assert(!hitCtx.includes("低置信"));
assert(hitCtx.includes("A"));

const lowCtx = formatCatalogCandidatesCtx(
  [{ rank: 1, score: 0.3, name: "B", above_threshold: false }],
  "low_confidence",
  "zh"
);
assert(lowCtx.includes("低置信"));
assert(lowCtx.includes("B"));

console.log("test_catalog_plan_ctx.mjs OK");