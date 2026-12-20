import assert from "node:assert/strict";
import { heuristicNeedsWeb } from "../../agent/functions/lib/tavily.js";
import {
  COMPANY_PROMPT_EN,
  COMPANY_PROMPT_ZH,
} from "../../functions/lib/company-profile.js";

assert.equal(typeof heuristicNeedsWeb, "function");

// 外部事实问题应返回 true（分类器漏判时的粗兜底）
// 含 must_pass_cases true 全清单 + 公司词与强外部词冲突穿透用例
const webTrue = [
  "某API免费额度是多少",
  "qwen3.8-flash 与 omni 区别？哪个更适合编程",
  "这个模型最新价格/限流/上下文长度",
  "OpenAI API pricing and rate limit",
  "model quota credits docs",
  "第三方API接口文档在哪里",
  "这个模型最新版本什么时候发布",
  "这个模型的上下文长度和性能参数是多少",
  "你们产品的API文档在哪里",
  "你们设备支持哪些第三方API",
  "你们方案的SDK怎么用",
  // 第三轮新增：概念门显式实体/事实豁免、目录门穿透、文档型号实体
  "解释一下OpenAI和Qwen的区别",
  "什么是OpenAI API的定价",
  "介绍一下最新模型是什么",
  "你们产品有哪些API文档",
  "你们产品有哪些第三方API",
  "你们产品有什么API接口",
  "微信支付接口文档在哪里",
  "阿里云接口文档在哪里",
  "Java接口文档在哪里",
  "iPhone 16和iPhone 15哪个好",
  "RTX 5090参数",
  // 第四轮新增：时效问句不被裸「是什么」拦截、API 列表问句
  "今天新闻是什么",
  "今天是什么新闻",
  "今天天气是什么",
  "今天是什么天气",
  "今天的新闻是什么",
  "你们产品有哪些API",
  "你们产品API有哪些",
];
for (const q of webTrue) {
  assert.equal(heuristicNeedsWeb(q), true, `expected web=true: ${q}`);
}

// 目录/公司/售后/概念解释/翻译应优先返回 false，绝不误触发 web
// 含 must_pass_cases false 全清单 + 概念解释与公司培训/目录同义词用例
const webFalse = [
  "你好",
  "你们有什么产品",
  "杭州迪微有哪些产品",
  "有没有装配线方案",
  "换方案",
  "保修多久",
  "怎么报修",
  "翻译：今天天气不错",
  "你们售后怎么样？",
  "有设备案例吗",
  "解释一下HTTP和HTTPS的区别",
  "请解释一下什么是API接口",
  "什么是参数方程",
  "如何升级Windows版本",
  "你们培训最新课程有哪些",
  "你们培训课程有哪些",
  "你们阀门产品有哪些",
  "你们服务方案有哪些",
  "你们产品价格多少",
  "API是什么",
];
for (const q of webFalse) {
  assert.equal(heuristicNeedsWeb(q), false, `expected web=false: ${q}`);
}

// 企业提示词：保留企业身份 + 一般知识出口 + 无法核实/不编造约束
assert.ok(COMPANY_PROMPT_ZH.includes("杭州迪微电液数控技术有限公司"));
assert.ok(COMPANY_PROMPT_ZH.includes("一般知识出口"));
assert.ok(COMPANY_PROMPT_ZH.includes("直接用常识简明回答"));
assert.ok(COMPANY_PROMPT_ZH.includes("不要用公司介绍式拒绝"));
assert.ok(COMPANY_PROMPT_ZH.includes("无法核实"));
assert.ok(COMPANY_PROMPT_ZH.includes("禁止编造"));
assert.ok(COMPANY_PROMPT_ZH.includes("左侧展示区"));

assert.ok(COMPANY_PROMPT_EN.includes("HZDV"));
assert.ok(COMPANY_PROMPT_EN.includes("General knowledge"));
assert.ok(COMPANY_PROMPT_EN.includes("answer directly with common sense"));
assert.ok(
  COMPANY_PROMPT_EN.includes("do not refuse with a company introduction")
);
assert.ok(COMPANY_PROMPT_EN.includes("cannot verify"));
assert.ok(COMPANY_PROMPT_EN.includes("do not invent"));
assert.ok(COMPANY_PROMPT_EN.includes("fabricate"));

console.log("test_heuristic_company_prompt.mjs ok");
