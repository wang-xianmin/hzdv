import { rotateTier2Queue } from "./tier2-preference.js";
import {
  pushTier2PointerPipelineNote,
  pushGenerateSuccessPipelineNote,
} from "./generate-candidate-notes.js";

const models = [
  { modelId: "m1", label: "One", tier: 2 },
  { modelId: "gemini-3-flash-preview", label: "Gemini Flash", tier: 2 },
  { modelId: "m3", label: "Three", tier: 2 },
];

const queue = [
  { target: { modelId: "m1", label: "One", tier: 2 }, via: "auto→tier2" },
  { target: { modelId: "m2", label: "Two", tier: 2 }, via: "auto→tier2" },
  {
    target: { modelId: "gemini-3-flash-preview", label: "Gemini Flash", tier: 2 },
    via: "auto→tier2",
  },
];
const rotated = rotateTier2Queue(queue, "gemini-3-flash-preview");
if (rotated[0].target.modelId !== "gemini-3-flash-preview") {
  throw new Error("rotate should put gemini first");
}

const notes = [];
const pref = { modelId: "gemini-3-flash-preview", reason: "quota:m1", ts: 1 };
const line = pushTier2PointerPipelineNote(notes, pref, models, "zh");
if (!line || !/第二梯队指针 → Gemini Flash（quota:m1）/.test(line)) {
  throw new Error("pointer note");
}

pushGenerateSuccessPipelineNote(
  notes,
  { label: "Gemini Flash" },
  1,
  "zh"
);
if (!notes.some((n) => /第 1 个可用/.test(n))) {
  throw new Error("ordinal note");
}

console.log("fix21-tier2-pointer-gate: ok");