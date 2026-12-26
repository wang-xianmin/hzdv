import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  issueWebIntelLoop,
  putWebIntelLoop,
  getWebIntelLoop,
} from "../../agent/functions/lib/web-intel-loop-store.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const path = (rel) => pathToFileURL(join(root, rel)).href;

const ORIGINAL = "WEBINTEL_PHASE_A_ORIGINAL_MARKER";
const FAKE_MARKER = "WEBINTEL_FAKE_BODY_MARKER";
const SEARCH_MARKER = "WEBINTEL_STEP_SEARCH_MARKER";
const MESSAGE = "Ling-1T 和 Qwen Max 编程能力";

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
    _map: map,
  };
}

function makeEnv(kv) {
  return { KV: kv, TAVILY_API_KEY: "test-key" };
}

async function postStep(onRequest, env, body) {
  const req = new Request("https://example.com/api/llm-webintel-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await onRequest({ request: req, env });
  const j = await res.json();
  return { status: res.status, j };
}

const { onRequest: onWebsearch } = await import(
  path("agent/functions/api/llm-websearch.js")
);
const { onRequest: onStep } = await import(
  path("agent/functions/api/llm-webintel-step.js")
);

const kv = makeMemoryKv();
const env = makeEnv(kv);

let tavilyCalls = 0;
globalThis.__HZDV_COORD_TEST_SKIP_AUTH = true;
globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY = async () => ({
  ok: true,
  query: MESSAGE,
  results: [{ title: ORIGINAL, url: "https://example.com/o", content: "x" }],
  latencyMs: 1,
  source: "tavily",
});
globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = async (_env, query) => {
  tavilyCalls += 1;
  return {
    ok: true,
    query: String(query),
    results: [{ title: SEARCH_MARKER, url: "https://example.com/s", content: "" }],
    latencyMs: 1,
    source: "tavily",
  };
};

let decisionInputs = [];
globalThis.__HZDV_COORD_TEST_LEVEL2_DECISION = async (_env, ctx) => {
  decisionInputs.push(String(ctx.webCtx || ""));
  return { ok: true, action: "stop" };
};

const webRes = await onWebsearch({
  request: new Request("https://example.com/api/llm-websearch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phone: "13800000000",
      message: MESSAGE,
      forceWeb: true,
      systemSettings: { webIntelLevel: 2, tavilySearchDepth: 0 },
    }),
  }),
  env,
});
const webBody = await webRes.json();
assert.ok(webBody.webIntelLoop && webBody.webIntelLoop.eligible);
const loopId = webBody.webIntelLoop.loopId;
assert.ok(webBody.webCtx.includes(ORIGINAL));

const loopAfterA = await getWebIntelLoop(kv, loopId);
assert.ok(loopAfterA.webCtx.includes(ORIGINAL));
assert.equal(loopAfterA.webCtx, webBody.webCtx);

decisionInputs = [];
const decideFake = await postStep(onStep, env, {
  phone: "13800000000",
  message: MESSAGE,
  loopId,
  phase: "decide",
  webCtx: FAKE_MARKER,
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(decideFake.status, 200);
assert.ok(decideFake.j.webCtx.includes(ORIGINAL));
assert.ok(!decideFake.j.webCtx.includes(FAKE_MARKER));
assert.equal(decisionInputs.length, 1);
assert.ok(decisionInputs[0].includes(ORIGINAL));
assert.ok(!decisionInputs[0].includes(FAKE_MARKER));

tavilyCalls = 0;
const noLoopSearch = await postStep(onStep, env, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: "",
  phase: "search",
  query: "anything",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(noLoopSearch.status, 403);
assert.equal(tavilyCalls, 0);

const kv2 = makeMemoryKv();
const env2 = makeEnv(kv2);
const rec = await issueWebIntelLoop(kv2, {
  phone: "13800000000",
  message: MESSAGE,
  webCtx: ORIGINAL,
});
rec.pendingDecision = { action: "search", query: "alpha-query" };
rec.stepCount = 0;
await putWebIntelLoop(kv2, rec);

const forgery = await postStep(onStep, env2, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec.loopId,
  phase: "search",
  query: "beta-query",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(forgery.status, 403);
assert.equal(tavilyCalls, 0);

rec.pendingDecision = null;
rec.stepCount = 0;
await putWebIntelLoop(kv2, rec);
globalThis.__HZDV_COORD_TEST_LEVEL2_DECISION = async () => ({
  ok: true,
  action: "search",
  query: "good-q",
});
const decideQ = await postStep(onStep, env2, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec.loopId,
  phase: "decide",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(decideQ.status, 200);
const searchOk = await postStep(onStep, env2, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec.loopId,
  phase: "search",
  query: "good-q",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(searchOk.status, 200);
assert.ok(searchOk.j.webCtx.includes(SEARCH_MARKER));
assert.equal(tavilyCalls, 1);

const kv3 = makeMemoryKv();
const env3 = makeEnv(kv3);
const rec3 = await issueWebIntelLoop(kv3, {
  phone: "13800000000",
  message: MESSAGE,
  webCtx: ORIGINAL,
});
rec3.stepCount = 4;
rec3.pendingDecision = null;
await putWebIntelLoop(kv3, rec3);
const atLimit = await postStep(onStep, env3, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec3.loopId,
  phase: "decide",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(atLimit.status, 403);

const kv4 = makeMemoryKv();
const env4 = makeEnv(kv4);
const rec4 = await issueWebIntelLoop(kv4, {
  phone: "13800000000",
  message: MESSAGE,
  webCtx: ORIGINAL,
});
rec4.loopStartedAt = Date.now() - 91000;
await putWebIntelLoop(kv4, rec4);
const expired = await postStep(onStep, env4, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec4.loopId,
  phase: "decide",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(expired.status, 403);

globalThis.__HZDV_COORD_TEST_LEVEL2_DECISION = async () => ({
  ok: true,
  action: "stop",
});
const kv5 = makeMemoryKv();
const env5 = makeEnv(kv5);
const rec5 = await issueWebIntelLoop(kv5, {
  phone: "13800000000",
  message: MESSAGE,
  webCtx: ORIGINAL,
});
rec5.stepCount = 2;
await putWebIntelLoop(kv5, rec5);
const decideStop = await postStep(onStep, env5, {
  phone: "13800000000",
  message: MESSAGE,
  loopId: rec5.loopId,
  phase: "decide",
  systemSettings: { webIntelLevel: 2 },
});
assert.equal(decideStop.status, 200);
assert.equal(decideStop.j.stepCount, 3);
assert.equal(tavilyCalls, 1);

delete globalThis.__HZDV_COORD_TEST_SKIP_AUTH;
delete globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
delete globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
delete globalThis.__HZDV_COORD_TEST_LEVEL2_DECISION;

console.log("test_web_intel_step.mjs OK");