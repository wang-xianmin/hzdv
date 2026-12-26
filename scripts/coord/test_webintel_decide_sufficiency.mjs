import assert from "node:assert/strict";
import {
  enforceIntelDecisionGuard,
  isQuestionNeedsAuthoritativeAnswer,
} from "../../agent/functions/lib/web-intel-material-hints.js";

const webCtx =
  "【材料说明】未读到正文。\n\n官网域：example.test\n\n【官网搜索】\n[1] t\nURL: https://www.example.test/a\n旧文称某款为旗舰";
const msg = "某系列的旗舰型号当前是哪一款？";
assert.ok(isQuestionNeedsAuthoritativeAnswer(msg));

const out = enforceIntelDecisionGuard({
  decision: { action: "stop", reason: "enough" },
  message: msg,
  webCtx,
  stepCount: 0,
  maxSteps: 4,
});
assert.notEqual(out.action, "stop");
assert.ok(out.action === "search" || out.action === "open");

const atLimit = enforceIntelDecisionGuard({
  decision: { action: "stop" },
  message: msg,
  webCtx,
  stepCount: 3,
  maxSteps: 4,
});
assert.equal(atLimit.action, "stop");

console.log("test_webintel_decide_sufficiency.mjs OK");