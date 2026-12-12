import {
  candidateFailurePhrase,
  recordCandidateFailureForPipeline,
  pushGenerateSuccessPipelineNote,
  refreshCandidateFailurePipelineNote,
} from "./generate-candidate-notes.js";

const notes = [];
const attempts = [];

const r429 = { ok: false, status: 429, error: "rate limited" };
const r400 = { ok: false, status: 400, error: "bad request business" };

if (candidateFailurePhrase(r429, "zh") !== "429 限流") {
  throw new Error("phrase 429");
}
if (candidateFailurePhrase(r400, "zh") !== "400 业务") {
  throw new Error("phrase 400");
}

recordCandidateFailureForPipeline(
  notes,
  attempts,
  "zh",
  { label: "Nemotron" },
  r429
);
recordCandidateFailureForPipeline(
  notes,
  attempts,
  "zh",
  { label: "Gemma4" },
  r400
);

const failLine = notes.find((n) => /^② 候选失败：/.test(n));
if (!failLine) {
  throw new Error("missing fail line");
}
if (!/Nemotron（429 限流）/.test(failLine)) {
  throw new Error("nemotron entry");
}
if (!/Gemma4（400 业务）/.test(failLine)) {
  throw new Error("gemma entry");
}
if (failLine.includes("rate limited")) {
  throw new Error("must not leak raw error");
}

const attempts2 = [];
recordCandidateFailureForPipeline(
  notes,
  attempts2,
  "zh",
  { label: "A" },
  r429
);
recordCandidateFailureForPipeline(notes, attempts2, "zh", { label: "B" }, r400);
recordCandidateFailureForPipeline(
  notes,
  attempts2,
  "zh",
  { label: "C" },
  { ok: false, status: 500 }
);
recordCandidateFailureForPipeline(
  notes,
  attempts2,
  "zh",
  { label: "D" },
  { ok: false, status: 503 }
);
const fail3 = notes.filter((n) => /^② 候选失败：/.test(n)).pop();
const parts = fail3.replace("② 候选失败：", "").split(" · ");
if (parts.length !== 3 || parts.some((p) => p.indexOf("D（") >= 0)) {
  throw new Error("max 3 entries");
}

pushGenerateSuccessPipelineNote(notes, { label: "Qwen-Plus" }, 3, "zh");
const okLine = notes.find((n) => /② 生成 → Qwen-Plus（第 3 个可用）/.test(n));
if (!okLine) {
  throw new Error("success line");
}

console.log("fix20-candidate-notes-gate: ok");