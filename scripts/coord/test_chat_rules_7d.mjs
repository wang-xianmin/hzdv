import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const txt = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-chat.js"),
  "utf8"
);
assert.ok(txt.includes("webMaterialRule7d"));
assert.ok(txt.includes("7d）"));
assert.ok(txt.includes("webRuleCtx"));
assert.ok(!txt.includes("webintel_material_insufficient"));
assert.ok(!txt.includes("body.notes"));

console.log("test_chat_rules_7d.mjs OK");