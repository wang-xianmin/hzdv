import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { putWebIntelLoop } from "../../agent/functions/lib/web-intel-loop-store.js";
import { parseOpenFailedUrls } from "../../agent/functions/lib/web-intel-material-hints.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const path = (rel) => pathToFileURL(join(root, rel)).href;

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
const loopId = "coord-open-continue";
const message = "当前旗舰型号";
const webCtx =
  "【材料说明】\n\n官网域：example.test\n\n【官网搜索】\nURL: https://www.example.test/a";
await putWebIntelLoop(kv, {
  loopId,
  phone: "13800000000",
  message,
  loopStartedAt: Date.now(),
  stepCount: 0,
  pendingDecision: { action: "open", url: "https://www.example.test/a" },
  webCtx,
});

globalThis.__HZDV_COORD_TEST_SKIP_AUTH = true;
globalThis.__HZDV_COORD_TEST_OPEN_FETCH = async () => ({
  ok: false,
  error: "js_shell",
});

const res = await onStep({
  request: new Request("https://example.com/api/llm-webintel-step", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phone: "13800000000",
      message,
      loopId,
      phase: "open",
      url: "https://www.example.test/a",
    }),
  }),
  env: { KV: kv },
});
const body = await res.json();
assert.equal(res.status, 200);
assert.equal(body.continueLoop, true);
assert.equal(body.stepCount, 1);
assert.ok(String(body.webCtx || "").includes("【调研·打开失败】"));
assert.ok(/https:\/\/[^\s]*example\.test/i.test(String(body.webCtx || "")));

delete globalThis.__HZDV_COORD_TEST_OPEN_FETCH;
delete globalThis.__HZDV_COORD_TEST_SKIP_AUTH;

console.log("test_webintel_open_continue.mjs OK");