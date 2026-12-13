import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  createRoundDeadline,
  parseModelAttemptTimeoutMs,
  resolvePerAttemptBudgetCap,
  attemptBudgetMs,
} from "../../agent/functions/lib/llm-round-deadline.js";
import { recordCandidateFailureForPipeline } from "../../agent/functions/lib/generate-candidate-notes.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");

const slowModel = {
  modelId: "qwen3.7-plus",
  label: "Qwen",
  attemptTimeoutMs: 25000,
};
if (parseModelAttemptTimeoutMs(slowModel) !== 25000) {
  throw new Error("parse 25000");
}
if (parseModelAttemptTimeoutMs({ attemptTimeoutMs: 3000 }) !== null) {
  throw new Error("reject 3s");
}
const d = createRoundDeadline(60000, Date.now());
const cap = resolvePerAttemptBudgetCap(d, 4, slowModel);
if (cap !== 25000) {
  throw new Error("model cap should be 25000 got " + cap);
}
const eff = d.attemptTimeoutMs(cap, 1000);
if (eff !== 25000 && d.remainingMs() >= 25000) {
  throw new Error("effective timeout should be 25s when budget allows");
}
const plain = { modelId: "fast" };
const shared = attemptBudgetMs(d, 4);
if (resolvePerAttemptBudgetCap(d, 4, plain) !== shared) {
  throw new Error("unconfigured should use shared clamp");
}

const notes = [];
const attempts = [];
const gemma = { modelId: "gemma4", label: "Gemma4" };
const timeout = { ok: false, status: 504, error: "硬超时", upstreamError: { kind: "timeout" } };
const fail400 = { ok: false, status: 400, error: "bad" };
recordCandidateFailureForPipeline(notes, attempts, "zh", gemma, timeout);
recordCandidateFailureForPipeline(notes, attempts, "zh", gemma, fail400);
const failLine = notes.find((n) => /^② 候选失败：/.test(n));
if (!failLine || !/Gemma4（400 业务）×2/.test(failLine)) {
  throw new Error("dedup fail line: " + failLine);
}
if ((failLine.match(/Gemma4/g) || []).length !== 1) {
  throw new Error("duplicate gemma rows");
}

const ui = readFileSync(join(repoRoot, "agent/public/ai-assist.js"), "utf8");
if (!ui.includes("连接中断，正在从服务端续取结果")) {
  throw new Error("resume hint copy missing");
}
if (!ui.includes('t("已续取", "Resumed")') && !ui.includes('t("已续取", "resumed")')) {
  throw new Error("resumed success copy missing");
}

console.log("fix27-attempt-fail-resume-gate: ok");