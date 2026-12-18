import {
  appendLlmDebugEvent,
  createStreamProgressSampler,
  formatLlmTraceLine,
  isLlmDebugLogEnabled,
  llmDebugProgressIntervalMs,
  LLM_DBG_MAX_EVENTS,
  LLM_DBG_PROGRESS_MS_DEFAULT,
} from "../../agent/functions/lib/llm-debug-log.js";
import {
  appendSrvBuildMark,
  resolveSrvBuildStamp,
  SRV_BUILD_STAMP_DEFAULT,
} from "../../agent/functions/lib/build-stamp.js";

if (resolveSrvBuildStamp({ CF_PAGES_COMMIT_SHA: "abc123def456789" }) !== "abc123def456") {
  throw new Error("CF_PAGES_COMMIT_SHA priority");
}
if (resolveSrvBuildStamp(null) !== SRV_BUILD_STAMP_DEFAULT) {
  throw new Error("default stamp");
}

const marked = appendSrvBuildMark("fail", {
  CF_PAGES_COMMIT_SHA: "deadbeef0000000000",
});
if (!marked.includes("[srv:deadbeef0000]")) {
  throw new Error("appendSrvBuildMark uses CF commit");
}

if (isLlmDebugLogEnabled({})) {
  throw new Error("default KV disabled");
}
if (!isLlmDebugLogEnabled({ LLM_DEBUG_LOG: "1" })) {
  throw new Error("LLM_DEBUG_LOG=1 should enable KV");
}
if (isLlmDebugLogEnabled({ LLM_DEBUG_LOG: "0" })) {
  throw new Error("LLM_DEBUG_LOG=0 should disable KV");
}

if (llmDebugProgressIntervalMs(null) !== LLM_DBG_PROGRESS_MS_DEFAULT) {
  throw new Error("default progress interval");
}
if (llmDebugProgressIntervalMs({ LLM_DEBUG_PROGRESS_MS: "15000" }) !== 15000) {
  throw new Error("custom progress interval");
}

const sampler = createStreamProgressSampler(Date.now() - 500);
sampler.onTransportChunk(120);
sampler.onTokenDelta("hi", "think");
const snap = sampler.snapshot("running");
if (snap.chunks !== 1 || snap.bytes !== 120 || snap.chars !== 2 || snap.reasoning_chars !== 5) {
  throw new Error("sampler counts");
}
if (snap.first_token_ms == null || snap.first_token_ms < 0) {
  throw new Error("first_token_ms");
}

const line = formatLlmTraceLine("t1", "m1", 2, snap);
if (!/^\[llm-trace\] id=t1 step=generate model=m1 attempt=2/.test(line)) {
  throw new Error("trace line prefix");
}
if (!/status=running/.test(line)) {
  throw new Error("trace line status");
}

let puts = 0;
const kv = {
  async get() {
    return null;
  },
  async getWithMetadata() {
    return { value: null };
  },
  async put() {
    puts += 1;
  },
};
await appendLlmDebugEvent({ LLM_DEBUG_LOG: "0", KV: kv }, "turn-x", {
  chars: 99,
});
if (puts !== 0) {
  throw new Error("KV zero write when LLM_DEBUG_LOG=0");
}

puts = 0;
const store = new Map();
const kv2 = {
  async get(k) {
    return store.get(k) || null;
  },
  async getWithMetadata(k) {
    return { value: store.get(k) || null };
  },
  async put(k, v) {
    store.set(k, v);
    puts += 1;
  },
};
const envOn = { KV: kv2, LLM_DEBUG_LOG: "1" };
for (let i = 0; i < LLM_DBG_MAX_EVENTS + 5; i++) {
  await appendLlmDebugEvent(envOn, "turn-ring", {
    chars: i,
    status: "running",
  });
}
const raw = store.get("llm:dbg:turn-ring");
const arr = JSON.parse(raw);
if (!Array.isArray(arr) || arr.length !== LLM_DBG_MAX_EVENTS) {
  throw new Error("ring cap " + (arr && arr.length));
}
if (arr[0].chars !== 5) {
  throw new Error("ring evict oldest");
}
if (arr.some((e) => e.reply || e.phone)) {
  throw new Error("no body fields");
}

if (
  !formatLlmTraceLine("x", "slow", 1, {
    elapsed_ms: 60001,
    chunks: 3,
    chars: 0,
    reasoning_chars: 0,
    status: "running",
  }).includes("elapsed_ms=60001")
) {
  throw new Error("slow progress line");
}

console.log("fix15-llm-debug-gate: ok stamp=" + resolveSrvBuildStamp(null));