import assert from "node:assert/strict";
import {
  officialSearchAllowsNamedSku,
  officialDirectLandingEntityRelevant,
  parseSkuMainGeneration,
} from "../../agent/functions/lib/web-intel-material-hints.js";

const flagshipQ = "Qwen 系列的旗舰模型是哪个？";
const web4 = `【材料说明】未读到正文。

官网域：dashscope.aliyun.com

【官网搜索】
[1] models
URL: https://help.aliyun.com/qwen
页面介绍 Qwen4-Max 参数最大，另提及 Qwen2.5-Max 旧档。`;
const r1 = officialSearchAllowsNamedSku({ message: flagshipQ, webCtx: web4 });
assert.equal(r1.allow, true);
assert.ok(String(r1.chosenSku).toLowerCase().includes("4"));

const plusOnly = `【官网搜索】\nURL: https://x.test/a\nQwen Plus 与 Qwen Turbo 套餐对比`;
assert.equal(
  officialSearchAllowsNamedSku({ message: flagshipQ, webCtx: plusOnly }).allow,
  false
);

const superOnly = `【官网搜索】\nURL: https://x.test/a\n旧文称某款为最强旗舰`;
assert.equal(
  officialSearchAllowsNamedSku({ message: flagshipQ, webCtx: superOnly }).allow,
  false
);

const tierPick = `【官网搜索】\nQwen3-Max 与 Qwen3-Pro 对比`;
const rTier = officialSearchAllowsNamedSku({ message: flagshipQ, webCtx: tierPick });
assert.equal(rTier.allow, true);
assert.ok(/max/i.test(String(rTier.chosenSku)));

assert.equal(parseSkuMainGeneration("Qwen2.5-Max"), 2.5);

assert.equal(
  officialDirectLandingEntityRelevant({
    url: "https://help.aliyun.com/lingma",
    text: "通义灵码",
    entity: "Qwen",
    message: flagshipQ,
  }),
  false
);
assert.equal(
  officialDirectLandingEntityRelevant({
    url: "https://help.aliyun.com/qwen/doc",
    text: "Qwen4 documentation",
    entity: "Qwen",
    message: flagshipQ,
  }),
  true
);

console.log("test_webintel_material_hints.mjs OK");