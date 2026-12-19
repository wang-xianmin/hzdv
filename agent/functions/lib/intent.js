/**
 * 意图分类器
 *
 * 方案一（vps）：VPS llama.cpp + Qwen2.5-1.5B
 *   INTENT_SERVICE_URL / INTENT_API_KEY
 * 方案二（cf）：CF 直调云端 7B（优先模型库 Qwen2.5-7B / 否则 SILICONFLOW）
 *
 * 输出：tier1|tier2|tier3，可选通道 catalog | web（互斥；不加则为 chat）
 */

import {
  chatCompletions,
  extractAssistantText,
  normalizeOpenAiCompatBase,
  resolveApiKey,
} from "./openai-compat.js";
import { resolveRouteMode } from "./route-mode.js";
import { isCompanyCatalogQuery } from "./catalog-query-intent.js";
import { COMPANY_REF_HINT_ZH } from "./host.js";

export { isCompanyCatalogQuery } from "./catalog-query-intent.js";

const CLASSIFY_PROMPT =
  "你是路由分类器。给用户消息分级，只输出一行。\n" +
  "格式：tier1|tier2|tier3，后面可加空格和通道标签 catalog 或 web（二者互斥，不能同时出现）。\n" +
  "tier1：打招呼、闲聊、寒暄。\n" +
  "tier2：常规任务（翻译、总结、解释、一般知识、网站功能、站内目录等）。\n" +
  "tier3：多步推理/长文/编程/方案规划。\n" +
  "通道（在 tier 之后）：\n" +
  "- catalog：本站产品/方案/案例/服务（售后质保培训等）、主展区展示与切换（有什么产品、换方案、回到产品展示、看看案例、保修多久等）。走站内目录，禁止 web。\n" +
  "- web：必须查外网最新新闻、实时数据、股价、天气、赛果、外部厂商新闻等。\n" +
  "- 不加通道：普通问答/翻译/概念解释（chat）。\n" +
  "额度类事实查询 → tier2 web。\n" +
  "模型/产品/API/服务的对比、区别、哪个更适合/更好用、价格/额度/最新规格等需查外部事实 → tier2 web。\n" +
  "仅明确要求写代码、代码实现、架构设计、长文多步推理、学习路线规划等 → tier3。\n" +
  COMPANY_REF_HINT_ZH + "\n" +
  "重要：涉及本公司/本站目录、服务或主展区导航，一律加 catalog，绝不要加 web。" +
  "产品/方案/案例/服务用哪一类由目录检索决定，你只标 catalog。\n" +
  "示例输出：tier1 / tier2 / tier2 catalog / tier2 web / tier3 / tier3 web";

const FEW_SHOT = [
  ["你好", "tier1"],
  ["hello, how are you", "tier1"],
  ["帮我把这段话翻译成英文：今天天气不错", "tier2"],
  ["什么是量子纠缠？", "tier2"],
  ["网站上怎么切换语言", "tier2"],
  ["你们有什么产品", "tier2 catalog"],
  ["你们有哪些单品", "tier2 catalog"],
  ["有没有系统集成的例子", "tier2 catalog"],
  ["迪微有什么产品？", "tier2 catalog"],
  ["有没有装配线方案", "tier2 catalog"],
  ["换方案", "tier2 catalog"],
  ["回到产品展示", "tier2 catalog"],
  ["再看看产品", "tier2 catalog"],
  ["切换到案例", "tier2 catalog"],
  ["你们有哪些售后服务", "tier2 catalog"],
  ["保修多久", "tier2 catalog"],
  ["怎么报修", "tier2 catalog"],
  ["杭州迪微的产品有哪些", "tier2 catalog"],
  ["今天有什么科技新闻", "tier2 web"],
  ["苹果现在股价多少", "tier2 web"],
  ["latest OpenAI model release news", "tier2 web"],
  ["qwen3.8-flash 与 qwen3.8-omni-flash 的主要区别？哪个更适合编程？", "tier2 web"],
  ["GPT-4o 和 Claude 哪个更适合写 Python 后端？", "tier2 web"],
    ["写一个 Python 快速排序并解释时间复杂度", "tier3"],
  ["帮我规划一个三个月的机器学习学习路线", "tier3"],
  ["免费额度够用几轮对话？", "tier2 web"],
  ["这个模型的价格和用量上限是多少", "tier2 web"],
  ["设计一个秒杀系统架构，并给出预算额度怎么分配", "tier3"],
];

/** 从带【近期对话】包装的分类输入中取出当前用户句 */
function currentUserUtterance(message) {
  const s = String(message || "");
  const m = s.match(/【当前】\s*\n?([\s\S]*)$/);
  return (m ? m[1] : s).trim();
}

/** 笔记用：+catalog / +web / 空 */
export function intentChannelSuffix(intent) {
  if (!intent) return "";
  if (intent.catalog) return " +catalog";
  if (intent.web) return " +web";
  return "";
}

export function intentTarget(env) {
  const baseUrl = normalizeOpenAiCompatBase(env.INTENT_SERVICE_URL);
  const apiKey = String(env.INTENT_API_KEY || "").trim();
  if (!baseUrl || !apiKey) return null;
  return {
    id: "builtin:intent",
    label: "Qwen2.5-1.5B 分类器",
    modelId: "qwen2.5-1.5b-instruct",
    baseUrl,
    apiKeyEnv: "INTENT_API_KEY",
    tier: 0,
  };
}

/** CF 模式：意图用云端 7B（优先库内 Qwen2.5-7B） */
export function cloudIntentTarget(env, models) {
  const enabled = (models || []).filter((m) => m && m.enabled !== false);
  const scored = enabled
    .filter((m) => m.modelId && m.baseUrl && resolveApiKey(env, m.apiKeyEnv))
    .map((m) => {
      const id = String(m.modelId || "").toLowerCase();
      const label = String(m.label || "").toLowerCase();
      let score = 0;
      if (/qwen2\.5-7b/.test(id) || /qwen2\.5-7b/.test(label)) score = 100;
      else if (m.tier === 1) score = 50 - (m.order || 0);
      else if (m.tier === 2) score = 20 - (m.order || 0);
      return { m, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (scored.length) {
    const m = scored[0].m;
    return {
      id: m.id || "cloud-intent",
      label: (m.label || m.modelId) + "（CF意图）",
      modelId: m.modelId,
      baseUrl: m.baseUrl,
      apiKeyEnv: m.apiKeyEnv,
      tier: m.tier || 1,
    };
  }
  const apiKey = resolveApiKey(env, "SILICONFLOW_API_KEY");
  if (!apiKey) return null;
  return {
    id: "builtin:cloud-intent-7b",
    label: "Qwen2.5-7B-Instruct（CF意图）",
    modelId: String(
      env.QWEN_LITE_MODEL || "Qwen/Qwen2.5-7B-Instruct"
    ).trim(),
    baseUrl: String(
      env.QWEN_BASE_URL ||
        env.SILICONFLOW_BASE_URL ||
        "https://api.siliconflow.cn/v1"
    ).trim(),
    apiKeyEnv: "SILICONFLOW_API_KEY",
    tier: 1,
  };
}

function parseClassify(text) {
  const s = String(text || "").toLowerCase();
  const m = s.match(/tier\s*([123])/);
  const tier = m ? Number(m[1]) : null;
  // catalog 优先于 web（互斥）
  const catalog = /\bcatalog\b/.test(s) || /目录/.test(s);
  const web =
    !catalog && (!!tier) && (/\bweb\b/.test(s) || /联网|搜网/.test(s));
  return { tier, catalog: !!(tier && catalog), web };
}

/**
 * @param {object} [opts]
 * @param {"vps"|"cf"} [opts.routeMode]
 * @param {object[]} [opts.models]  CF 模式选 7B 用
 * @returns {Promise<{
 *   tier: 1|2|3|null,
 *   catalog: boolean,
 *   web: boolean,
 *   latencyMs: number,
 *   error: string|null,
 *   raw?: string,
 *   via?: string,
 *   label?: string,
 * }>}
 */
export async function classifyIntent(env, message, opts) {
  const routeMode =
    (opts && opts.routeMode) ||
    resolveRouteMode(opts && opts.systemSettings, env, {
      country: opts && opts.country,
    });

  let target = null;
  let apiKey = "";
  let timeoutMs = 6000;
  let extraBody = { cache_prompt: true };
  let via = "vps→1.5B";

  if (routeMode === "cf") {
    target = cloudIntentTarget(env, (opts && opts.models) || []);
    if (!target) {
      return {
        tier: null,
        catalog: false,
        web: false,
        latencyMs: 0,
        error:
          "CF 模式意图未配置（需模型库 Qwen2.5-7B 或 SILICONFLOW_API_KEY）",
        raw: "",
        via: "cf→7B",
      };
    }
    apiKey = resolveApiKey(env, target.apiKeyEnv);
    timeoutMs = 25000;
    extraBody = null;
    via = "cf→7B";
  } else {
    target = intentTarget(env);
    if (!target) {
      return {
        tier: null,
        catalog: false,
        web: false,
        latencyMs: 0,
        error: "分类器未配置（INTENT_SERVICE_URL / INTENT_API_KEY）",
        raw: "",
        via: "vps→1.5B",
      };
    }
    apiKey = String(env.INTENT_API_KEY || "").trim();
    via = "vps→1.5B";
  }

  const result = await chatCompletions({
    baseUrl: target.baseUrl,
    apiKey,
    model: target.modelId,
    messages: [
      { role: "system", content: CLASSIFY_PROMPT },
      ...FEW_SHOT.flatMap(([u, a]) => [
        { role: "user", content: u },
        { role: "assistant", content: a },
      ]),
      { role: "user", content: String(message || "").slice(0, 800) },
    ],
    temperature: 0,
    max_tokens: 24,
    timeoutMs,
    extraBody,
    // CF 模式禁止经 VPS 代理
    upstreamBaseUrl: null,
    upstreamApiKey: null,
  });

  if (!result.ok) {
    let err = result.error || "分类器调用失败";
    try {
      const host = String(target.baseUrl || "")
        .replace(/^https?:\/\//i, "")
        .split("/")[0];
      if (host) err += " · 实际基址主机=" + host;
    } catch (e) {}
    if (
      result.status === 404 ||
      /\b404\b|not found/i.test(String(err))
    ) {
      err +=
        " · 若主机不是 intent.hzdv.net：Pages 变量未生效，请 Production → Retry deployment";
    }
    return {
      tier: null,
      catalog: false,
      web: false,
      latencyMs: result.latencyMs,
      error: err,
      raw: "",
      via,
      label: target.label,
    };
  }
  const raw = String(extractAssistantText(result.data) || "").trim();
  const parsed = parseClassify(raw);
  if (!parsed.tier) {
    return {
      tier: null,
      catalog: false,
      web: false,
      latencyMs: result.latencyMs,
      error: "分类器输出无法解析",
      raw,
      via,
      label: target.label,
    };
  }
  let tier = parsed.tier;
  let catalog = parsed.catalog;
  let web = parsed.web;
  // 规则兜底：站内目录问句强制 catalog，清掉 web
  if (isCompanyCatalogQuery(currentUserUtterance(message))) {
    catalog = true;
    web = false;
    if (!tier || tier === 1) tier = 2;
  }
  if (catalog) web = false;
  return {
    tier,
    catalog,
    web,
    latencyMs: result.latencyMs,
    error: null,
    raw,
    via,
    label: target.label,
  };
}
