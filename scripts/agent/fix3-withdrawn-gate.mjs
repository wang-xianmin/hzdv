/**
 * FIX3：撤档集合过滤候选
 */
import { omitWithdrawnTier2FromModels } from "../../agent/functions/lib/tier2-preference.js";

const models = [
  { tier: 2, modelId: "m-a" },
  { tier: 2, modelId: "m-b" },
  { tier: 2, modelId: "m-c" },
  { tier: 1, modelId: "t1" },
];

const withdrawn = new Set(["m-a", "m-b"]);
const left = omitWithdrawnTier2FromModels(models, withdrawn);
if (left.length !== 2) {
  throw new Error("expected 2 models left, got " + left.length);
}
if (left[0].modelId !== "m-c" || left[1].modelId !== "t1") {
  throw new Error("wrong filter order: " + left.map((m) => m.modelId).join(","));
}

console.log("fix3-withdrawn-gate: ok");