import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyIntentCatalogGuard,
  currentUserUtterance,
} from "../../agent/functions/lib/intent.js";
import {
  buildPlanPrompt,
  mapPlanToIntent,
} from "../../agent/functions/lib/turn-plan.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

const cat = (over) => ({ tier: 2, catalog: true, web: false, ...(over || {}) });

// ---------- 外部实体简介：否决 catalog → web=true ----------
for (const msg of [
  "Hanging Face是家什么样的公司?",
  "Hugging Face是家什么样的公司？",
  "我问的是Hugging Face是家什么样的公司？",
  "OpenAI是什么公司？",
  "介绍一下华为公司",
  "OpenAI 是做什么的？",
]) {
  const out = applyIntentCatalogGuard(cat(), msg);
  assert.equal(out.catalog, false, msg);
  assert.equal(out.web, true, msg);
  assert.equal(out.tier, 2, msg);
}
// tier 空/1 时抬到 2
assert.equal(applyIntentCatalogGuard(cat({ tier: 1 }), "OpenAI是什么公司？").tier, 2);
assert.equal(applyIntentCatalogGuard(cat({ tier: null }), "OpenAI是什么公司？").tier, 2);

// ---------- 普通定义（无外部实体词）：catalog=false，web 保持原值 ----------
{
  const out = applyIntentCatalogGuard(cat({ tier: 1 }), "什么是量子纠缠？");
  assert.equal(out.catalog, false);
  assert.equal(out.web, false);
  assert.equal(out.tier, 2);
}

// ---------- 非 catalog 输入保持原样 ----------
{
  const out = applyIntentCatalogGuard(
    { tier: 2, catalog: false, web: true },
    "Hugging Face是家什么样的公司？"
  );
  assert.equal(out.catalog, false);
  assert.equal(out.web, true);
  assert.equal(applyIntentCatalogGuard(null, "OpenAI是什么公司？"), null);
}

// ---------- 站内目录/售后保护：有信号保留 catalog=true/web=false ----------
for (const msg of [
  "你们有什么产品",
  "迪微有什么产品",
  "有没有装配线方案",
  "换方案",
  "保修多久",
  "怎么报修",
  "售后服务怎么样",
  "你们培训课程",
  "这个产品多少钱",
  "回到产品展示",
  "OpenAI是什么公司，你们有什么产品",
]) {
  const out = applyIntentCatalogGuard(cat(), msg);
  assert.equal(out.catalog, true, msg);
  assert.equal(out.web, false, msg);
}

// ---------- currentUserUtterance 只取当前句（历史目录信号不影响守卫） ----------
{
  const wrapped =
    "【近期对话】\n用户：你们有什么产品\n助手：已展示\n【当前】\nHugging Face是家什么样的公司？";
  assert.equal(currentUserUtterance(wrapped), "Hugging Face是家什么样的公司？");
  assert.equal(currentUserUtterance("  你好  "), "你好");
  const out = applyIntentCatalogGuard(cat(), wrapped);
  assert.equal(out.catalog, false);
  assert.equal(out.web, true);
  // 当前句是站内目录问句时仍保护（历史外部问题不误伤）
  const wrappedCat =
    "【近期对话】\n用户：Hugging Face是什么公司？\n【当前】\n你们有什么产品";
  const out2 = applyIntentCatalogGuard(cat(), wrappedCat);
  assert.equal(out2.catalog, true);
  assert.equal(out2.web, false);
}

// ---------- planner 同步守卫（helper 级行为） ----------
{
  const msg = "Hanging Face是家什么样的公司?";
  const intent = mapPlanToIntent({ need: "catalog", effort: "normal" });
  assert.equal(intent.catalog, true);
  const guarded = applyIntentCatalogGuard(intent, currentUserUtterance(msg));
  assert.equal(guarded.catalog, false);
  assert.equal(guarded.web, true);
  // llm-intent 内同步修正 plan.need 的等价逻辑
  const plan = { need: "catalog" };
  if (guarded.catalog !== intent.catalog && plan.need === "catalog") {
    plan.need = guarded.web ? "web" : "chat";
  }
  assert.equal(plan.need, "web");

  const catIntent = mapPlanToIntent({ need: "catalog", effort: "normal" });
  const catGuarded = applyIntentCatalogGuard(catIntent, "你们有什么产品");
  assert.equal(catGuarded.catalog, true);
}

// ---------- buildPlanPrompt 外部简介规则 ----------
{
  const prompt = buildPlanPrompt({ message: "Hugging Face 是什么公司？" });
  assert.ok(prompt.includes("外部公司/平台/品牌/模型简介"));
  assert.ok(prompt.includes("不是 catalog"));
  assert.ok(prompt.includes("本站产品/方案/案例/服务/主展区→catalog"));
}

// ---------- 静态断言 ----------
const intentSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/intent.js"),
  "utf8"
);
assert.ok(intentSrc.includes("外部公司/平台/品牌/模型简介"));
assert.ok(intentSrc.includes('["Hugging Face 是什么公司？", "tier2 web"]'));
assert.ok(intentSrc.includes('["Hanging Face 是家什么样的公司？", "tier2 web"]'));
assert.ok(intentSrc.includes('["我问的是 Hugging Face 是家什么样的公司？", "tier2 web"]'));
assert.ok(intentSrc.includes('["OpenAI 是做什么的？", "tier2 web"]'));
assert.ok(intentSrc.includes('["你们有什么产品", "tier2 catalog"]'));
assert.ok(/applyIntentCatalogGuard\(\s*\{ tier, catalog, web \}/.test(intentSrc));

const turnPlanSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/turn-plan.js"),
  "utf8"
);
assert.ok(turnPlanSrc.includes("外部公司/平台/品牌/模型简介"));
assert.ok(turnPlanSrc.includes("不是 catalog"));

const llmIntentSrc = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-intent.js"),
  "utf8"
);
assert.ok(llmIntentSrc.includes("applyIntentCatalogGuard"));
assert.ok(llmIntentSrc.includes('parsed.plan.need = guarded.web ? "web" : "chat"'));

console.log("test_intent_catalog_guard.mjs ok");
