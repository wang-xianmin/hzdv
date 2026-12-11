import {
  isReasoningCapableModel,
  resolveGenerateMaxTokens,
  bumpMaxTokensForLengthRetry,
} from "./llm-reasoning-budget.js";
import {
  finishLengthReasoningOnly,
  extractCompletionUsage,
} from "./openai-compat.js";
import { formatStructuredFailureDetail } from "./llm-failure.js";

const nemotron = {
  modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
  label: "Nemotron",
};
if (!isReasoningCapableModel(nemotron)) {
  throw new Error("nemotron should be reasoning capable");
}
if (resolveGenerateMaxTokens(nemotron, 420) !== 2048) {
  throw new Error("nemotron 420 should floor to 2048");
}
if (resolveGenerateMaxTokens({ modelId: "gpt-4o-mini" }, 420) !== 420) {
  throw new Error("non-reasoning 420 should stay 420");
}
if (
  resolveGenerateMaxTokens(
    Object.assign({}, nemotron, { maxTokens: 3000 }),
    420
  ) !== 3000
) {
  throw new Error("row maxTokens override");
}
if (bumpMaxTokensForLengthRetry(300) !== 1200) {
  throw new Error("4x bump");
}
if (bumpMaxTokensForLengthRetry(3000) !== 8192) {
  throw new Error("bump cap 8192");
}

const lengthBody = {
  choices: [
    {
      finish_reason: "length",
      message: { content: null, reasoning: "thoughts..." },
    },
  ],
  usage: { completion_tokens: 300, reasoning_tokens: 2676 },
};
if (!finishLengthReasoningOnly(lengthBody)) {
  throw new Error("length+reasoning-only should match");
}
const usage = extractCompletionUsage(lengthBody);
if (!usage || usage.reasoning_tokens !== 2676) {
  throw new Error("usage extract");
}

const detail = formatStructuredFailureDetail(
  {
    ok: false,
    status: 200,
    error: "reasoning_only",
    requestedMaxTokens: 300,
    completionUsage: usage,
    upstreamError: { host: "openrouter.ai", status: 200, kind: "business" },
  },
  nemotron,
  "zh"
);
if (!/max_tokens=300/.test(detail) || !/reasoning_tokens=2676/.test(detail)) {
  throw new Error("detail telemetry " + detail);
}

console.log("ok fix7-reasoning-budget-gate");