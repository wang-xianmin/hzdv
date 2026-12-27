import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const txt = fs.readFileSync(path.join(root, "agent/functions/api/llm-chat.js"), "utf8");
assert.ok(txt.includes("webMaterialRule7g"));
assert.ok(txt.includes("7g）"));
assert.ok(txt.includes("webRuleCtx"));

console.log("test_chat_rules_7g.mjs OK");