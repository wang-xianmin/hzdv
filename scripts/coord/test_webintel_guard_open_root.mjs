import assert from "node:assert/strict";
import { enforceIntelDecisionGuard } from "../../agent/functions/lib/web-intel-material-hints.js";
import { formatOfficialDirectSection } from "../../agent/functions/lib/official-web-ctx.js";

const webCtxSearchOnly =
  "官网域：brand.example\n【官网搜索】\nURL: https://brand.example/blog?id=9\n";
const out = enforceIntelDecisionGuard({
  decision: {
    action: "open",
    url: "https://brand.example/blog?id=9",
    reason: "llm",
  },
  message: "Which SeriesX flagship model is current?",
  webCtx: webCtxSearchOnly,
  stepCount: 0,
  maxSteps: 4,
});
assert.equal(out.action, "open");
assert.equal(out.url, "https://brand.example/");
assert.equal(out.reason, "guard_open_root_before_deep");
assert.ok(out.guarded);

const deepOnlyDirect = formatOfficialDirectSection(
  {
    ok: true,
    url: "https://brand.example/blog?id=9",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    text: "deep article ".repeat(20),
    materialTier: "substantive",
  },
  "zh"
);
const webCtxDeepNoRoot = `官网域：brand.example

${deepOnlyDirect}

【官网搜索】
URL: https://brand.example/blog?id=9
`;
const out2 = enforceIntelDecisionGuard({
  decision: {
    action: "open",
    url: "https://brand.example/blog?id=other",
    reason: "llm",
  },
  message: "Which SeriesX flagship model is current?",
  webCtx: webCtxDeepNoRoot,
  stepCount: 0,
  maxSteps: 4,
});
assert.equal(out2.url, "https://brand.example/");
assert.equal(out2.reason, "guard_open_root_before_deep");

console.log("test_webintel_guard_open_root.mjs OK");