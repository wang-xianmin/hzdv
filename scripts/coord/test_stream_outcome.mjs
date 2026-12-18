import assert from "node:assert/strict";
import {
  classifyStreamOutcome,
  finalizeEmptyStreamOutcome,
} from "../../agent/functions/lib/openai-compat.js";

const started = Date.now() - 50;
const base = {
  env: {},
  resStatus: 200,
  started,
  url: "https://x/v1/chat/completions",
  viaProxy: false,
  upstreamBaseUrl: null,
};

const titleOnly = "1. Some headline only";
const lenBad = classifyStreamOutcome({
  ...base,
  full: titleOnly,
  finishReason: "length",
  sawDone: false,
});
assert.equal(lenBad.ok, false);
assert.equal(lenBad.skippableReason, "length_truncated");
assert.equal(lenBad.needsLengthRetry, true);

const truncBad = classifyStreamOutcome({
  ...base,
  full: titleOnly,
  finishReason: "",
  sawDone: false,
});
assert.equal(truncBad.ok, false);
assert.equal(truncBad.skippableReason, "stream_truncated");

const okStop = classifyStreamOutcome({
  ...base,
  full: titleOnly,
  finishReason: "stop",
  sawDone: true,
});
assert.equal(okStop.ok, true);
assert.equal(okStop.text, titleOnly);

const strictOff = classifyStreamOutcome({
  ...base,
  env: { STREAM_TERMINAL_STRICT_OFF: "1" },
  full: titleOnly,
  finishReason: "",
  sawDone: false,
});
assert.equal(strictOff.ok, true);

const emptyReason = finalizeEmptyStreamOutcome({
  full: "",
  sawReasoning: true,
  resStatus: 200,
  buffer: "",
  started,
  url: base.url,
  viaProxy: false,
  upstreamBaseUrl: null,
});
assert.equal(emptyReason.ok, false);
assert.equal(emptyReason.skippableReason, "reasoning_only");

console.log("test_stream_outcome.mjs OK");