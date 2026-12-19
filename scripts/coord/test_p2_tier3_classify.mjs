import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const intentSrc = fs.readFileSync(path.join(root, "agent/functions/lib/intent.js"), "utf8");
assert(/模型\/产品\/API\/服务/.test(intentSrc));
assert(intentSrc.includes("qwen3.8-flash 与 qwen3.8-omni-flash"));
assert(intentSrc.includes('"tier2 web"'));

const chatSrc = fs.readFileSync(path.join(root, "agent/functions/api/llm-chat.js"), "utf8");
assert(chatSrc.includes("routeTier === 3"));
assert(
  /routeTier === 3\s*\?\s*Math\.min\(4/.test(chatSrc),
  "tier3 phased no-web should allow 4 attempts"
);

console.log("test_p2_tier3_classify.mjs OK");
