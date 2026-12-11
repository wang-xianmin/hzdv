/**
 * FIX3：连续两次撤档推进 + 第三次候选跳过撤档集合
 */
import {
  pickNextTier2PrefId,
  omitWithdrawnTier2FromModels,
} from "./tier2-preference.js";

const seq = ["m-a", "m-b", "m-c"];

let withdrawn = [];
let pref = "m-a";

function addWithdrawn(ids, id) {
  const out = ids.filter((x) => x !== id);
  out.push(id);
  return out;
}

function advanceUnavailable(failedId) {
  withdrawn = addWithdrawn(withdrawn, failedId);
  const next = pickNextTier2PrefId(seq, failedId, new Set(withdrawn));
  if (!next) throw new Error("no next after " + failedId);
  pref = next;
  return next;
}

const n1 = advanceUnavailable("m-a");
if (n1 !== "m-b") throw new Error("first advance expected m-b got " + n1);

const n2 = advanceUnavailable("m-b");
if (n2 !== "m-c") throw new Error("second advance expected m-c got " + n2);

const models = [
  { tier: 2, modelId: "m-a" },
  { tier: 2, modelId: "m-b" },
  { tier: 2, modelId: "m-c" },
];
const active = omitWithdrawnTier2FromModels(models, new Set(withdrawn));
if (active.length !== 1 || active[0].modelId !== "m-c") {
  throw new Error("third pass should only leave m-c");
}

console.log("ok fix3-withdrawn-gate pref=" + pref + " withdrawn=" + withdrawn.join(","));