import {
  supportsReasoningEffortField,
  effortBody,
} from "./llm-effort.js";
import {
  shouldRetryWithoutReasoning400,
  extraBodyHasReasoning,
} from "./openai-compat.js";

if (
  supportsReasoningEffortField("https://generativelanguage.googleapis.com/v1beta")
) {
  throw new Error("google generativelanguage should deny reasoning");
}
if (
  !supportsReasoningEffortField("https://openrouter.ai/api/v1")
) {
  throw new Error("openrouter should allow reasoning");
}
const proxyTarget = {
  effort: "low",
  baseUrl: "https://llm-proxy.example/v1",
};
if (
  effortBody(proxyTarget, {
    baseUrl: "https://llm-proxy.example/v1",
    upstreamBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
  })
) {
  throw new Error("proxy+google upstream should not emit reasoning");
}
if (
  !effortBody(proxyTarget, {
    baseUrl: "https://openrouter.ai/api/v1",
    upstreamBaseUrl: null,
  })
) {
  throw new Error("openrouter row should emit reasoning when effort set");
}
const eb = { reasoning: { effort: "low" } };
if (
  !shouldRetryWithoutReasoning400(
    400,
    "Invalid JSON payload received. Unknown name \"reasoning\"",
    "",
    eb
  )
) {
  throw new Error("should retry without reasoning on google-like 400");
}
if (!extraBodyHasReasoning(eb)) throw new Error("extraBodyHasReasoning");
console.log("ok fix4-reasoning-gate");