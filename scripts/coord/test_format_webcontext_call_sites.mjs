import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const files = [
  "agent/functions/api/llm-websearch.js",
  "agent/functions/lib/official-web-run.js",
  "agent/functions/api/llm-chat.js",
];
for (const rel of files) {
  const txt = fs.readFileSync(path.join(root, rel), "utf8");
  const hits = txt.match(/formatWebContext\([^)]*intel_step/g) || [];
  assert.equal(hits.length, 0, rel + " must not pass intel_step");
}

const step = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-webintel-step.js"),
  "utf8"
);
assert.ok(step.includes('context: "intel_step"'));

console.log("test_format_webcontext_call_sites.mjs OK");