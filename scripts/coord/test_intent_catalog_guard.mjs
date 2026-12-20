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
assert.ok(intentSrc.includes("泛化举例追问"));
assert.ok(intentSrc.includes('["你能举2个例子吗？", "tier2"]'));
assert.ok(intentSrc.includes("GENERIC_EXAMPLE_FOLLOWUP_RE"));
assert.ok(/applyIntentCatalogGuard\(\s*\{ tier, catalog, web \}/.test(intentSrc));

const turnPlanSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/turn-plan.js"),
  "utf8"
);
assert.ok(turnPlanSrc.includes("外部公司/平台/品牌/模型简介"));
assert.ok(turnPlanSrc.includes("不是 catalog"));
assert.ok(turnPlanSrc.includes("举2个例子/举个例子"));

const llmIntentSrc = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-intent.js"),
  "utf8"
);
assert.ok(llmIntentSrc.includes("applyIntentCatalogGuard"));
assert.ok(llmIntentSrc.includes('parsed.plan.need = guarded.web ? "web" : "chat"'));

// ---------- 泛化举例追问：第5问继承上文主题 ----------
{
  // 裸句无历史：否决 catalog、web 保持 false、tier2（绝不走 catalog）
  const bare = applyIntentCatalogGuard(cat(), "你能举2个例子吗?");
  assert.equal(bare.catalog, false);
  assert.equal(bare.web, false);
  assert.equal(bare.tier, 2);
  const bareEn = applyIntentCatalogGuard(cat(), "Can you give me two examples?");
  assert.equal(bareEn.catalog, false);

  // 带第4问历史（免费调用/open/anthropic/gemini）：否决且 web=true
  const q4Wrapped =
    "【近期对话】\n用户：有免费调用的吗? 除了 open、anthropic、gemini这3家之外的\n【当前】\n你能举2个例子吗?";
  const withQ4 = applyIntentCatalogGuard(cat(), q4Wrapped);
  assert.equal(withQ4.catalog, false);
  assert.equal(withQ4.web, true);
  assert.equal(withQ4.tier, 2);

  // 带第3/4问 Hugging Face/模型/OpenAI 历史：同理否决并升 web
  const hfWrapped =
    "【近期对话】\n用户：Hugging Face是家什么样的公司?\n助手：Hugging Face 是 AI 公司。\n用户：它上面有模型吗?\n用户：有免费调用的吗? 除了 openai、anthropic、gemini这3家之外的\n【当前】\n你能举2个例子吗?";
  const withHf = applyIntentCatalogGuard(cat(), hfWrapped);
  assert.equal(withHf.catalog, false);
  assert.equal(withHf.web, true);

  // 站内目录历史：保留 catalog（不误伤）
  const catWrapped =
    "【近期对话】\n用户：你们有什么产品？\n助手：相关产品/方案已在左侧展示区列出…\n【当前】\n能举2个例子吗?";
  const kept = applyIntentCatalogGuard(cat(), catWrapped);
  assert.equal(kept.catalog, true);
  assert.equal(kept.web, false);

  // 裸「例子」不再单独作为强信号，但带系统集成语境仍保护
  const sysExample = applyIntentCatalogGuard(cat(), "有没有系统集成的例子");
  assert.equal(sysExample.catalog, true);
  const sysExample2 = applyIntentCatalogGuard(cat(), "举个系统集成的例子");
  assert.equal(sysExample2.catalog, true);
}

// ---------- 最近主题优先：混合外部/站内历史按最后信号位置胜出 ----------
{
  // 先外部（OpenAI/免费调用）后站内产品再举例 → 站内更近，保留 catalog
  const extThenCat =
    "【近期对话】\n用户：OpenAI 有免费调用的吗？\n助手：有免费额度。\n用户：你们有什么产品？\n助手：相关产品已在左侧展示区列出。\n【当前】\n能举2个例子吗?";
  const r1 = applyIntentCatalogGuard(cat(), extThenCat);
  assert.equal(r1.catalog, true);
  assert.equal(r1.web, false);

  // 站内产品 + 助手同句含「模型」与展示区信号（展示区更靠后）→ 判站内保留 catalog
  const mixedSentence =
    "【近期对话】\n用户：你们有什么产品？\n助手：这些 AI 模型相关产品在左侧展示区。\n【当前】\n能举2个例子吗?";
  const r2 = applyIntentCatalogGuard(cat(), mixedSentence);
  assert.equal(r2.catalog, true);
  assert.equal(r2.web, false);

  // 售后/保修历史（质保/安装调试）+ 举例 → 保留 catalog
  const serviceHist =
    "【近期对话】\n用户：保修多久？\n助手：整机质保一年，安装调试免费。\n【当前】\n你能举个例子吗？";
  const r3 = applyIntentCatalogGuard(cat(), serviceHist);
  assert.equal(r3.catalog, true);
  assert.equal(r3.web, false);

  // 先站内后外部模型再举例 → 外部更近，否决并升 web
  const catThenExt =
    "【近期对话】\n用户：你们有什么产品？\n助手：已在展示区列出。\n用户：它上面有 OpenAI 的模型吗？\n【当前】\n你能举2个例子吗?";
  const r4 = applyIntentCatalogGuard(cat(), catThenExt);
  assert.equal(r4.catalog, false);
  assert.equal(r4.web, true);
  assert.equal(r4.tier, 2);

  // 英文外部模型历史 + 英文举例追问 → 否决并升 web
  const enWrapped =
    "【近期对话】\nuser: What free models does Hugging Face have?\n【当前】\nGive me 2 examples";
  const r5 = applyIntentCatalogGuard(cat(), enWrapped);
  assert.equal(r5.catalog, false);
  assert.equal(r5.web, true);
}

// ---------- 仅 AI/英文模型词历史（无品牌名）：独立 AI 边界 + models/LLM/GPT ----------
{
  const aiHistCases = [
    ["聊聊 AI 吧", "你能举2个例子吗?"],
    ["What free models are available?", "Give me 2 examples"],
    ["What can LLM do?", "你能举2个例子吗?"],
    ["What can AI do?", "Give me 2 examples"],
    ["GPT 怎么样", "你能举2个例子吗?"],
  ];
  for (const [hist, cur] of aiHistCases) {
    const wrapped = `【近期对话】\n用户：${hist}\n【当前】\n${cur}`;
    const out = applyIntentCatalogGuard(cat(), wrapped);
    assert.equal(out.catalog, false, hist);
    assert.equal(out.web, true, hist);
    assert.equal(out.tier, 2, hist);
  }
  // \bai\b 边界负例：email 子串不应升 web（仅泛化举例裸否决、web 保持 false）
  const emailWrapped =
    "【近期对话】\n用户：my email is test@example.com\n【当前】\n你能举2个例子吗?";
  const emailOut = applyIntentCatalogGuard(cat(), emailWrapped);
  assert.equal(emailOut.catalog, false);
  assert.equal(emailOut.web, false);
}

console.log("test_intent_catalog_guard.mjs ok");
