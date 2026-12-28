import assert from "node:assert/strict";
import { enforceIntelDecisionGuard } from "../../agent/functions/lib/web-intel-material-hints.js";

const webCtx = "官网域：brand.example\n【官网搜索】\nURL: https://brand.example/blog?id=9\n";
const out = enforceIntelDecisionGuard({
  decision: {
    action: "open",
    url: "https://brand.example/blog?id=9",
    reason: "llm",
  },
  message: "Which SeriesX flagship model is current?",
  webCtx,
  stepCount: 0,
  maxSteps: 4,
});
assert.equal(out.action, "open");
assert.equal(out.url, "https://brand.example/");
assert.equal(out.reason, "guard_open_root_before_deep");
assert.ok(out.guarded);

console.log("test_webintel_guard_open_root.mjs OK");
