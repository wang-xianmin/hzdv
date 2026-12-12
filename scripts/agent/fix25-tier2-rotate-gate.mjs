import { rotateTier2Queue, identOf } from "./tier2-preference.js";

function mk(modelId) {
  return { target: { modelId, tier: 2, label: modelId }, via: "auto→tier2" };
}

function ids(queue) {
  return queue.map((item) => identOf(item));
}

const queue = [mk("A"), mk("B"), mk("C"), mk("D")];
const rotated = rotateTier2Queue(queue, "B");
const expect = ["B", "C", "D", "A"];
if (JSON.stringify(ids(rotated)) !== JSON.stringify(expect)) {
  throw new Error(
    "rotate B in [A,B,C,D] want " + expect.join(",") + " got " + ids(rotated).join(",")
  );
}

const nemotronFirst = [mk("nemotron"), mk("gemma4"), mk("qwen3.7-plus")];
const rotGemma = rotateTier2Queue(nemotronFirst, "gemma4");
if (JSON.stringify(ids(rotGemma)) !== JSON.stringify(["gemma4", "qwen3.7-plus", "nemotron"])) {
  throw new Error("gemma4 timeout successor should be qwen not nemotron: " + ids(rotGemma).join(","));
}

const withDup = [mk("A"), mk("B"), mk("B"), mk("C")];
const rotDup = rotateTier2Queue(withDup, "B");
if (ids(rotDup).join(",") !== "B,C,A") {
  throw new Error("dedup then rotate: " + ids(rotDup).join(","));
}

const tierMixed = [
  { target: { modelId: "t1", tier: 1 }, via: "t1" },
  mk("A"),
  mk("B"),
  { target: { modelId: "t3", tier: 3 }, via: "t3" },
];
const rotMixed = rotateTier2Queue(tierMixed, "B");
if (identOf(rotMixed[0]) !== "t1" || identOf(rotMixed[3]) !== "t3") {
  throw new Error("tier1/tier3 must stay fixed");
}
if (ids(rotMixed.slice(1, 3)).join(",") !== "B,A") {
  throw new Error("tier2 segment rotate: " + ids(rotMixed).join(","));
}

console.log("fix25-tier2-rotate-gate: ok");