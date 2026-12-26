import assert from "node:assert/strict";
import { formatWebContext } from "../../agent/functions/lib/tavily.js";

const pack = {
  ok: true,
  query: "q",
  source: "tavily",
  results: [{ title: "t", url: "https://example.test/x", content: "c" }],
};

const news = formatWebContext(pack, "zh");
assert.match(news, /下列即为最新/);

const intel = formatWebContext(pack, "zh", { context: "intel_step" });
assert.ok(!intel.includes("下列即为最新"));
assert.match(intel, /分步调研材料/);

console.log("test_format_webcontext_intel_mode.mjs OK");