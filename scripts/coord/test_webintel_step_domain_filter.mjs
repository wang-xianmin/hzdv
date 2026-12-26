import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  parseOfficialDomainFromWebCtx,
  filterTavilyPackByOfficialDomain,
} from "../../agent/functions/lib/official-web-ctx.js";
import { putWebIntelLoop } from "../../agent/functions/lib/web-intel-loop-store.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const path = (rel) => pathToFileURL(join(root, rel)).href;

const webCtxBase =
  "【材料说明】未读到官网正文。\n\n官网域：openai.com\n\n【官网搜索】\n1. a https://openai.com/a";
assert.equal(parseOfficialDomainFromWebCtx(webCtxBase), "openai.com");
assert.equal(parseOfficialDomainFromWebCtx("no line here"), "");

const mixed = filterTavilyPackByOfficialDomain(
  {
    ok: true,
    results: [
      { url: "https://openai.com/x", title: "x", content: "1" },
      { url: "https://smzdm.com/y", title: "y", content: "2" },
    ],
  },
  "openai.com"
);
assert.equal(mixed.results.length, 1);
assert.ok(mixed.results[0].url.includes("openai.com"));

function makeMemoryKv() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async put(k, v) {
      map.set(k, v);
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

const { onRequest: onStep } = await import(path("agent/functions/api/llm-webintel-step.js"));

const kv = makeMemoryKv();
const env = { KV: kv };
const loopId = "coord-test-loop-domain-filter";
const message = "Qwen flagship";
await putWebIntelLoop(kv, {
  loopId,
  phone: "13800000000",
  message,
  loopStartedAt: Date.now(),
  stepCount: 0,
  pendingDecision: { action: "search", query: "openai pricing" },
  webCtx: webCtxBase,
});

let lastOpts = null;
globalThis.__HZDV_COORD_TEST_SKIP_AUTH = true;
globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = async (_env, _query, opts) => {
  lastOpts = opts;
  return {
    ok: true,
    query: "openai pricing",
    results: [
      { title: "ok", url: "https://openai.com/p", content: "c" },
      { title: "off", url: "https://www.smzdm.com/p", content: "c2" },
    ],
    latencyMs: 1,
    source: "tavily",
  };
};

const res = await onStep({
  request: new Request("https://example.com/api/llm-webintel-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phone: "13800000000",
      message,
      loopId,
      phase: "search",
      query: "openai pricing",
    }),
  }),
  env,
});
const body = await res.json();
assert.equal(res.status, 200);
assert.ok(body.success);
assert.deepEqual(lastOpts.includeDomains, ["openai.com"]);
assert.ok(!body.webCtx.includes("smzdm.com"));

delete globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
delete globalThis.__HZDV_COORD_TEST_SKIP_AUTH;

console.log("test_webintel_step_domain_filter.mjs OK");