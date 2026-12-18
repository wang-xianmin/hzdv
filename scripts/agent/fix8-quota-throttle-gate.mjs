import {
  isTransientRateLimit,
  isQuotaError,
  hasQuotaHardMarker,
} from "../../agent/functions/lib/model-health.js";
import { afterGenerateAttemptSideEffects } from "../../agent/functions/lib/llm-failure.js";

const transient = { status: 429, error: "rate limit exceeded" };
if (!isTransientRateLimit(transient)) {
  throw new Error("plain 429 should be transient");
}
if (isQuotaError(transient)) {
  throw new Error("plain 429 must not be quota");
}

const daily = {
  status: 429,
  error: "free-models-per-day limit reached",
};
if (!isQuotaError(daily)) {
  throw new Error("429 with free-models-per-day should be quota");
}
if (isTransientRateLimit(daily)) {
  throw new Error("daily 429 must not be transient");
}

const pay402 = { status: 402, error: "Payment Required" };
if (!isQuotaError(pay402)) {
  throw new Error("402 should be quota");
}

const empty429 = { status: 429 };
if (!isTransientRateLimit(empty429)) {
  throw new Error("429 missing body should be transient (D)");
}
if (hasQuotaHardMarker(empty429)) {
  throw new Error("empty 429 has no hard marker");
}

let putCalls = 0;
const kv = {
  async get() {
    return null;
  },
  async put() {
    putCalls += 1;
  },
};
const notes = [];
await afterGenerateAttemptSideEffects(
  {},
  kv,
  { modelId: "m-free", tier: 2 },
  transient,
  { notes, uiLang: "zh", failedLabel: "free" }
);
if (putCalls !== 1) {
  throw new Error("transient 429 should write short cooldown once, got " + putCalls);
}
if (!notes.some((n) => /限流|429/.test(n))) {
  throw new Error("expected throttled note");
}
if (!notes.some((n) => /冷却/.test(n))) {
  throw new Error("expected cooldown note for transient 429");
}

console.log("ok fix8-quota-throttle-gate");