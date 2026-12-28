import assert from "node:assert/strict";
import { buildWebMaterialRules } from "../../agent/functions/api/llm-chat.js";

const allowCtx = {
  message: "Qwen 系列的旗舰模型是哪个？",
  entity: "Qwen",
  webCtx: `【材料说明】未读到正文。
官网域：dashscope.aliyun.com
【官网搜索】
URL: https://help.aliyun.com/a
Qwen4-Max 与 Qwen2.5-Max`,
};
const allowZh = buildWebMaterialRules("zh", allowCtx);
assert.ok(allowZh.includes("7c′"));
assert.ok(allowZh.includes("7d′"));
assert.ok(!allowZh.includes("7c）若无【官网直查】"));
assert.ok(!allowZh.includes("7g）"));

const denyCtx = {
  message: "某系列的旗舰型号当前是哪一款？",
  webCtx:
    "【材料说明】未读到正文。\n\n官网域：example.test\n\n【官网搜索】\n[1] t\nURL: https://www.example.test/a\n旧文称某款为旗舰",
};
const denyZh = buildWebMaterialRules("zh", denyCtx);
assert.ok(denyZh.includes("7c）若无【官网直查】"));
assert.ok(denyZh.includes("7g）"));
assert.ok(!denyZh.includes("7c′"));

const directCtx = {
  message: "Qwen 旗舰？",
  webCtx: "【官网直查】URL：https://x.test/\n正文 Qwen4-Max\n【官网搜索】y",
};
const directZh = buildWebMaterialRules("zh", directCtx);
assert.ok(!directZh.includes("7c）若无【官网直查】"));

const directHigh = {
  message: "SeriesX 旗舰？",
  entity: "SeriesX",
  webCtx: "【官网直查】\nURL: https://seriesx.example/\nSeriesX3-Max\n【官网搜索】\nSeriesX4-Max\n",
};
const directHighZh = buildWebMaterialRules("zh", directHigh);
assert.ok(directHighZh.includes("7h"));

console.log("test_chat_rules_7d.mjs OK");
