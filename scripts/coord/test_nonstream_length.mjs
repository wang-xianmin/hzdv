import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const COMPAT = path.resolve(ROOT, "agent/functions/lib/openai-compat.js");

const {
  chatCompletions,
  finishLengthWithContent,
  finishLengthReasoningOnly,
  extractAssistantText,
} = await import(COMPAT);

const nativeFetch = globalThis.fetch;

function bodyJson(finish_reason, message, usage) {
  return JSON.stringify({
    choices: [{ finish_reason, message }],
    usage: usage || { completion_tokens: 12, total_tokens: 20 },
  });
}

function mockSeqFetch(bodies) {
  let n = 0;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const idx = Math.min(n, bodies.length - 1);
    n += 1;
    calls.push({ url: String(url), init });
    const text = typeof bodies[idx] === "function" ? bodies[idx](calls.length) : bodies[idx];
    return { ok: true, status: 200, text: async () => text };
  };
  return {
    get count() {
      return n;
    },
    calls,
    lastBody() {
      const raw = calls[calls.length - 1]?.init?.body;
      return raw ? JSON.parse(String(raw)) : null;
    },
  };
}

const BASE = {
  baseUrl: "https://llm.example/v1",
  apiKey: "k",
  model: "test-model",
  messages: [{ role: "user", content: "hi" }],
};

/* T1 */
assert.equal(
  finishLengthWithContent({
    choices: [{ finish_reason: "length", message: { content: "partial {" } }],
  }),
  true
);
assert.equal(
  finishLengthReasoningOnly({
    choices: [
      {
        finish_reason: "length",
        message: { content: "", reasoning_content: "think" },
      },
    ],
  }),
  true
);
assert.equal(finishLengthWithContent({
  choices: [
    {
      finish_reason: "length",
      message: { content: "", reasoning_content: "think" },
    },
  ],
}), false);
assert.equal(
  finishLengthWithContent({
    choices: [{ finish_reason: "length", message: { content: "   " } }],
  }),
  false
);
assert.equal(
  finishLengthWithContent({
    choices: [{ finish_reason: "stop", message: { content: "ok" } }],
  }),
  false
);
assert.equal(finishLengthWithContent({ choices: [] }), false);

/* T2 retry success */
const seq2 = mockSeqFetch([
  bodyJson("length", { content: '{"plan":' }),
  bodyJson("stop", { content: '{"plan":"complete"}' }),
]);
const ok2 = await chatCompletions({ ...BASE, max_tokens: 256 });
assert.equal(ok2.ok, true);
assert.equal(seq2.count, 2);
assert.equal(seq2.lastBody().max_tokens, 1024);
assert.equal(ok2.tokenBudgetRetried, true);
assert.equal(extractAssistantText(ok2.data), '{"plan":"complete"}');

/* T3 exhausted */
const seq3 = mockSeqFetch([
  bodyJson("length", { content: "truncated-1" }),
  bodyJson("length", { content: "truncated-2" }),
  bodyJson("length", { content: "truncated-3" }),
]);
const bad3 = await chatCompletions({ ...BASE, max_tokens: 2048 });
assert.equal(bad3.ok, false);
assert.equal(bad3.error, "finish=length · 内容被截断");
assert.equal(bad3.skippableReason, "length_truncated");
assert.equal(bad3.data, null);
assert.ok(bad3.requestedMaxTokens > 0);
assert.ok(bad3.completionUsage);
assert.equal(bad3.upstreamError?.kind, "timeout");
assert.equal(seq3.count, 3);
assert.equal(seq3.lastBody().max_tokens, 8192);

/* T4 low budget */
const seq4 = mockSeqFetch([bodyJson("length", { content: "x".repeat(80) })]);
const tightDeadline = {
  remainingMs: () => 5000,
  isExpired: () => false,
  attemptTimeoutMs: (cap) => cap,
};
const bad4 = await chatCompletions({
  ...BASE,
  max_tokens: 256,
  roundDeadline: tightDeadline,
});
assert.equal(bad4.ok, false);
assert.equal(seq4.count, 1);
assert.equal(bad4.skippableReason, "length_truncated");

/* T5 reasoning-only path unchanged + stop ok */
const seq5a = mockSeqFetch([
  bodyJson("length", { content: null, reasoning_content: "chain" }),
  bodyJson("length", { content: null, reasoning_content: "chain2" }),
]);
const bad5 = await chatCompletions({ ...BASE, max_tokens: 300 });
assert.equal(bad5.ok, false);
assert.equal(bad5.error, "finish=length · 预算不足无法扩大 max_tokens");
assert.equal(seq5a.count, 2);

const seq5b = mockSeqFetch([bodyJson("stop", { content: "hello" })]);
const ok5 = await chatCompletions({ ...BASE, max_tokens: 128 });
assert.equal(ok5.ok, true);
assert.equal(extractAssistantText(ok5.data), "hello");

/* T6 static: truncated branch must not expose partial data */
const src = fs.readFileSync(COMPAT, "utf8");
assert.ok(src.includes("finishLengthWithContent"));
const contentLenIdx = src.indexOf("if (finishLengthWithContent(data))");
assert.ok(contentLenIdx >= 0, "finishLengthWithContent branch missing");
const contentLenWin = src.slice(contentLenIdx, contentLenIdx + 1400);
assert.ok(contentLenWin.includes("data: null"));
assert.ok(contentLenWin.includes('skippableReason: "length_truncated"'));
assert.ok(contentLenWin.includes("finish=length · 内容被截断"));

globalThis.fetch = nativeFetch;

console.log("test_nonstream_length.mjs OK");
