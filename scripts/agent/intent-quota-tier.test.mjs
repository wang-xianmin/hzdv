/**
 * 额度类事实查询错判 tier3 —— 修复回归（T19 / T20）
 *
 * 背景：CLASSIFY_PROMPT 无「额度/价格/用量/限额」类目、FEW_SHOT 23 对额度类零命中
 *       ⇒ Qwen2.5-1.5B 把「几轮」泛化成推理 ⇒ 裸输出 tier3 ⇒ llm-chat 走 [3,2,1]
 *       而非 [2,3,1]，最重的 tier3 模型被排到队首。
 * 修复：P1 CLASSIFY_PROMPT 加 1 行规则 + P2 FEW_SHOT 追加 3 对（2 正例 + 1 负例护栏）。
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules、不写 KV、不耗任何配额。
 *   - 全部断言基于源码文本静态抽取（与 llm-intent-notes.test.mjs 同范式）
 *   - 反向护栏可用 HZDV_TEST_ROOT=<临时树> 指定被还原成旧实现的树（应当红）
 *
 * 用法：node scripts/agent/intent-quota-tier.test.mjs
 * 退出码：0 = 全绿；1 = 有断言失败（fail-fast，首红即定位点）
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.HZDV_TEST_ROOT
  ? path.resolve(process.env.HZDV_TEST_ROOT)
  : path.resolve(HERE, "../..");

const P_INTENT = path.resolve(ROOT, "agent/functions/lib/intent.js");
const SRC = fs.readFileSync(P_INTENT, "utf8");

/* ================================================================= 源码工具 */

/** md5（Node 内置 crypto，零依赖） */
function md5(s) {
  return crypto.createHash("md5").update(String(s), "utf8").digest("hex");
}

/** 归一化空白（忽略缩进差异的行级锚点断言） */
function norm(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

/**
 * 【M2 配方固化】抽取 `parseClassify` 函数块并 strip 尾换行后取 md5。
 *
 * Debugger 复审要求：护栏常数 fcea9f93… 必须能在测试内被复现，
 * 否则「不许改 parseClassify」这条保险丝不可复现 = 形同虚设。
 * 已在 5 种切法上逐一复现（indexOf+slice / 行范围 / 正则 / awk 等价 / strip），
 * 结果完全一致；本测试采用配方 A（indexOf + j+2，含 "}" 不含其后换行）。
 */
function extractParseClassifyBlock(src) {
  const i = src.indexOf("function parseClassify(text) {");
  if (i < 0) return null;
  const j = src.indexOf("\n}", i);
  if (j < 0) return null;
  return src.slice(i, j + 2).replace(/\n+$/, "");
}

/** 抽取 FEW_SHOT 数组块（`const FEW_SHOT = [` … `];`） */
function extractFewShotBlock(src) {
  const i = src.indexOf("const FEW_SHOT = [");
  if (i < 0) return null;
  const j = src.indexOf("];", i);
  if (j < 0) return null;
  return src.slice(i, j + 2);
}

/** 抽取 FEW_SHOT 的 [user, answer] 对 */
function extractFewShotPairs(src) {
  const blk = extractFewShotBlock(src);
  if (!blk) return null;
  const re =
    /\[\s*"((?:[^"\\]|\\.)*)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\]/g;
  const pairs = [];
  let m;
  while ((m = re.exec(blk)) !== null) {
    pairs.push([m[1], m[2]]);
  }
  return pairs;
}

/** 统计子串出现次数 */
function countOf(hay, needle) {
  return hay.split(needle).length - 1;
}

/* ================================================================= 期望常量 */

const EXPECT_RULE_LINE = '"额度类事实查询 → tier2 web。\\n" +';
const ANCHOR_CHANNEL_LAST = '"- 不加通道：普通问答/翻译/概念解释（chat）。\\n" +';
const ANCHOR_CATALOG_PRIORITY =
  '"重要：涉及本公司/本站目录、服务或主展区导航，一律加 catalog，绝不要加 web。" +';
const ANCHOR_EXAMPLES =
  '"示例输出：tier1 / tier2 / tier2 catalog / tier2 web / tier3 / tier3 web"';
const ANCHOR_TIER1 = '"tier1：打招呼、闲聊、寒暄。\\n" +';
const ANCHOR_TIER2 =
  '"tier2：常规任务（翻译、总结、解释、一般知识、网站功能、站内目录等）。\\n" +';
const ANCHOR_TIER3 = '"tier3：多步推理/长文/编程/方案规划。\\n" +';

/** M2 固化常数：parseClassify 函数块（strip 尾换行）的 md5 */
const PARSE_CLASSIFY_MD5 = "fcea9f93da3f71d688e78da35666177d";

/** 本单新增的 3 对（P2），逐字期望 */
const NEW_PAIRS = [
  ["免费额度够用几轮对话？", "tier2 web"],
  ["这个模型的价格和用量上限是多少", "tier2 web"],
  ["设计一个秒杀系统架构，并给出预算额度怎么分配", "tier3"],
];
const EXPECT_PAIR_COUNT = 26; // 基线 23 + 本单 3

/* ================================================================ T19
 * few-shot 答案格式不变式
 *   - 每对答案严格匹配 ^tier[123]( (catalog|web))?$
 *   - 通道互斥：不得同时出现 catalog 与 web
 *   - 配对计数守恒：23 → 26
 *   - 本单新增 3 对逐字在位且位于末尾
 */
console.log("T19 few-shot 答案格式不变式");
{
  const pairs = extractFewShotPairs(SRC);
  assert.ok(pairs, "T19: 无法抽取 FEW_SHOT 数组（结构变了？）");
  assert.equal(
    pairs.length,
    EXPECT_PAIR_COUNT,
    "T19: FEW_SHOT 配对数应为 " + EXPECT_PAIR_COUNT + "（基线 23 + 本单 3），实际 " +
      pairs.length
  );

  const RE_ANSWER = /^tier[123]( (catalog|web))?$/;
  pairs.forEach(([u, a], i) => {
    assert.ok(
      typeof u === "string" && u.trim().length > 0,
      "T19: 第 " + (i + 1) + " 对用户侧为空"
    );
    assert.ok(
      typeof a === "string" && a.trim().length > 0,
      "T19: 第 " + (i + 1) + " 对答案侧为空"
    );
    assert.ok(
      RE_ANSWER.test(a),
      "T19: 第 " + (i + 1) + " 对答案 [" + a + "] 不满足 ^tier[123]( (catalog|web))?$"
    );
    assert.equal(
      a,
      a.trim(),
      "T19: 第 " + (i + 1) + " 对答案含首尾空白"
    );
    assert.ok(
      !/[。．.，,；;！!？?]/.test(a),
      "T19: 第 " + (i + 1) + " 对答案含多余标点"
    );
    // 通道互斥（格式不变式已隐含，这里显式断言便于定位）
    assert.ok(
      !(/catalog/.test(a) && /web/.test(a)),
      "T19: 第 " + (i + 1) + " 对答案同时含 catalog 与 web（通道必须互斥）"
    );
  });

  // 本单新增 3 对：逐字 + 位于末尾
  const tail = pairs.slice(pairs.length - NEW_PAIRS.length);
  assert.deepEqual(
    tail,
    NEW_PAIRS,
    "T19: FEW_SHOT 末尾 3 对必须逐字等于本单新增对（顺序：2 正例 + 1 负例护栏）"
  );

  // 负例护栏：含「预算/额度」的真 tier3 句必须在位，且标签为 tier3
  const neg = tail[2];
  assert.equal(
    neg[1],
    "tier3",
    "T19: 负例护栏句的标签必须是 tier3（防止规则行/正例把真 tier3 误降为 tier2）"
  );
  assert.ok(
    /额度/.test(neg[0]),
    "T19: 负例护栏句必须含「额度」类词（否则不构成反向护栏）"
  );
}
console.log("  ✅ T19");

/* ================================================================ T20
 * 规则行在位 + 保护面零改动（负例护栏）
 *   正向：规则行精确串在位、位置正确（通道定义之后 / catalog 优先规则之前）、
 *         prompt 末位权威（catalog 优先句在示例输出之前）、tier 三条定义行未改
 *   负向：parseClassify 块 md5、timeoutMs、模型参数、通道互斥、catalog 兜底、
 *         硬编码模型黑名单 —— 全部必须与基线一致
 */
console.log("T20 规则行在位 + 保护面零改动");
{
  /* ---------- 正向：规则行 ---------- */
  assert.equal(
    countOf(SRC, EXPECT_RULE_LINE),
    1,
    "T20: 规则行必须恰好出现 1 次（形态：\"额度类事实查询 → tier2 web。\\n\" +）"
  );

  const iRule = SRC.indexOf(EXPECT_RULE_LINE);
  const iChannel = SRC.indexOf(ANCHOR_CHANNEL_LAST);
  const iCatalog = SRC.indexOf(ANCHOR_CATALOG_PRIORITY);
  const iExamples = SRC.indexOf(ANCHOR_EXAMPLES);
  assert.ok(iChannel >= 0, "T20: 未找到通道段锚点「- 不加通道：…」");
  assert.ok(iCatalog >= 0, "T20: 未找到 catalog 优先锚点");
  assert.ok(iExamples >= 0, "T20: 未找到示例输出锚点");

  assert.ok(
    iRule > iChannel,
    "T20: 规则行必须排在通道定义之后（模型须先知道 web 是什么）"
  );
  assert.ok(
    iRule < iCatalog,
    "T20: 规则行必须排在 catalog 优先规则之前（保住末位权威）"
  );
  assert.ok(
    iCatalog < iExamples,
    "T20: catalog 优先句必须排在示例输出之前"
  );

  /* ---------- 正向：tier 三条定义行未被改动 ---------- */
  assert.equal(countOf(SRC, ANCHOR_TIER1), 1, "T20: tier1 定义行被改动");
  assert.equal(countOf(SRC, ANCHOR_TIER2), 1, "T20: tier2 定义行被改动");
  assert.equal(countOf(SRC, ANCHOR_TIER3), 1, "T20: tier3 定义行被改动");

  /* ---------- 负向：parseClassify 块 md5（M2 配方固化） ---------- */
  const blk = extractParseClassifyBlock(SRC);
  assert.ok(blk, "T20: 无法抽取 parseClassify 函数块");
  assert.equal(
    md5(blk),
    PARSE_CLASSIFY_MD5,
    "T20: parseClassify 函数块被改动（md5 必须等于 " + PARSE_CLASSIFY_MD5 + "）"
  );

  /* ---------- 负向：timeoutMs / 模型参数 / 通道互斥 ---------- */
  assert.equal(
    countOf(SRC, "let timeoutMs = 6000;"),
    1,
    "T20: `let timeoutMs = 6000;` 必须唯一在位（禁改 timeoutMs）"
  );
  assert.equal(
    countOf(SRC, "timeoutMs = 25000;"),
    1,
    "T20: `timeoutMs = 25000;` 必须唯一在位（禁改 timeoutMs）"
  );
  assert.equal(
    countOf(SRC, "temperature: 0,"),
    1,
    "T20: `temperature: 0,` 必须唯一在位（禁改模型参数）"
  );
  assert.equal(
    countOf(SRC, "max_tokens: 24,"),
    1,
    "T20: `max_tokens: 24,` 必须唯一在位（禁改模型参数）"
  );
  assert.equal(
    countOf(SRC, "let extraBody = { cache_prompt: true };"),
    1,
    "T20: `let extraBody = { cache_prompt: true };` 必须唯一在位（禁改模型参数）"
  );
  assert.ok(
    norm(SRC).includes(
      norm('const web =\n    !catalog && (!!tier) && (/\\bweb\\b/.test(s) || /联网|搜网/.test(s));')
    ),
    "T20: parseClassify 的通道互斥判定被改动"
  );

  /* ---------- 负向：catalog 兜底块未改动 ---------- */
  const fallbackBlock = [
    "if (isCompanyCatalogQuery(currentUserUtterance(message))) {",
    "catalog = true;",
    "web = false;",
    "if (!tier || tier === 1) tier = 2;",
    "}",
  ].join("\n");
  assert.ok(
    norm(SRC).includes(norm(fallbackBlock)),
    "T20: isCompanyCatalogQuery 规则兜底块被改动（禁动 catalog 兜底）"
  );
  assert.ok(
    norm(SRC).includes(norm("if (catalog) web = false;")),
    "T20: `if (catalog) web = false;` 被改动（通道互斥兜底）"
  );

  /* ---------- 负向：禁硬编码剔除模型行 ---------- */
  const blacklist = ["particle", "openrouter", "zen"];
  blacklist.forEach((w) => {
    const hit = SRC.toLowerCase().includes(w);
    assert.ok(
      !hit,
      "T20: intent.js 出现硬编码模型黑名单字面量 \"" + w +
        "\"（D5：404 行处置是纯运维单，代码禁硬编码剔除）"
    );
  });
}
console.log("  ✅ T20");

console.log("\n✅ 全部通过：T19–T20（intent-quota-tier）");
