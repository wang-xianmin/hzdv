import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  AGENT_TURN_PREFIX,
  createThrottledTurnSaver,
  saveAgentTurn,
  TURN_SAVE_THROTTLE_MS,
} from "../../agent/functions/lib/agent-turn-store.js";
import {
  appendLlmDebugEvent,
  isLlmDebugLogEnabled,
} from "../../agent/functions/lib/llm-debug-log.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

assert.ok(TURN_SAVE_THROTTLE_MS >= 10000);

const failKv = {
  async get() {
    return null;
  },
  async put() {
    throw new Error("kv quota exceeded");
  },
};
assert.equal(await saveAgentTurn({ KV: failKv }, { id: "t-fail" }), false);

let putCount = 0;
const store = new Map();
const kv = {
  async get(key) {
    return store.get(key) || null;
  },
  async put(key, value) {
    putCount += 1;
    store.set(key, value);
  },
};

const saver = createThrottledTurnSaver({ KV: kv }, { id: "t-throttle", partialReply: "" }, 40);
for (let i = 0; i < 30; i++) {
  saver.update({ partialReply: "p".repeat(i + 1), status: "streaming" });
}
await new Promise(function (r) {
  setTimeout(r, 120);
});
const putsAfterBurst = putCount;
await saver.flush({ status: "done", partialReply: "final-text" });
assert.ok(putsAfterBurst > 0 && putsAfterBurst < 30, "throttle put count=" + putsAfterBurst);
assert.ok(putCount >= putsAfterBurst, "flush may add one more put");
const row = JSON.parse(store.get(AGENT_TURN_PREFIX + "t-throttle"));
assert.equal(row.status, "done");
assert.equal(row.partialReply, "final-text");

assert.equal(isLlmDebugLogEnabled({}), false);
assert.equal(isLlmDebugLogEnabled(null), false);
assert.equal(isLlmDebugLogEnabled({ LLM_DEBUG_LOG: "1" }), true);
assert.equal(isLlmDebugLogEnabled({ LLM_DEBUG_LOG: "true" }), true);
assert.equal(isLlmDebugLogEnabled({ LLM_DEBUG_LOG: "0" }), false);

const badDbgKv = {
  async get() {
    throw new Error("read fail");
  },
  async getWithMetadata() {
    throw new Error("read fail");
  },
  async put() {
    throw new Error("write fail");
  },
};
assert.equal(
  await appendLlmDebugEvent({ KV: badDbgKv, LLM_DEBUG_LOG: "1" }, "dbg1", { chars: 1 }),
  false
);

const chatSrc = readFileSync(
  join(root, "agent/functions/api/llm-chat.js"),
  "utf8"
);
const manual = chatSrc.match(
  /async function streamManualGenerate[\s\S]*?(?=async function streamAutoGenerate)/
);
const auto = chatSrc.match(
  /async function streamAutoGenerate[\s\S]*?(?=export async function onRequest)/
);
assert.ok(manual && manual[0].includes("turnSaver.update"), "manual turnSaver.update");
assert.ok(auto && auto[0].includes("turnSaver.update"), "auto turnSaver.update");
assert.ok(!manual[0].includes("saveAgentTurn(env"), "manual onDelta no direct saveAgentTurn");
assert.ok(!auto[0].includes("onDelta") || !/onDelta[\s\S]*saveAgentTurn/.test(auto[0]), "auto onDelta no saveAgentTurn");

console.log("test_agent_turn_kv.mjs OK");