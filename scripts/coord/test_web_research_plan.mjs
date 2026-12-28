import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  validateWebResearchPlan,
  isTier2WebResearchEnabled,
  PLANNER_TIMEOUT_MS,
  PLANNER_RETRY_MIN_MS,
  parsePlannerJson,
  isRetryablePlannerError,
  runWebResearchPlanner,
  pickWebPlannerTargets,
  prioritizeWebPlannerTargets,
  coerceOfficialPlanAfterPlanner,
  isJunkOfficialEntity,
  inferVendorEntitiesFromContext,
} from "../../agent/functions/lib/web-research-plan.js";
import { evaluateOfficialMultiCompleteness } from "../../agent/functions/lib/official-web-run.js";
import { WEBSEARCH_TOTAL_MS } from "../../agent/functions/api/llm-websearch.js";
import { POLICY_MODEL_IDS } from "../../agent/functions/lib/model-policy.js";
import { LLM_MODELS_KV_KEY } from "../../agent/functions/lib/llm-models-store.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

assert.ok(PLANNER_TIMEOUT_MS > 8000 && PLANNER_TIMEOUT_MS <= 12000);
assert.ok(PLANNER_RETRY_MIN_MS >= 1500);
assert.ok(WEBSEARCH_TOTAL_MS >= 25000 && WEBSEARCH_TOTAL_MS <= 30000);

assert.equal(isJunkOfficialEntity("", { message: "x" }), true);
assert.equal(isJunkOfficialEntity("三者的价格", { message: "Qwen GLM MiniMax" }), true);
const inferredVendors = inferVendorEntitiesFromContext(
  "到三者官网查 Qwen GLM MiniMax 价格",
  []
);
assert.ok(inferredVendors.length >= 2);
const coercedPlan = coerceOfficialPlanAfterPlanner(
  { strategy: "general", entity: "three", queries: [], steps: [], reason: "" },
  { message: "请到官网查 Qwen 和 GLM 定价", history: [], uiLang: "zh" }
);
assert.ok(coercedPlan.coerced);
assert.equal(coercedPlan.webPlan.strategy, "official_multi");

const dualMissing = evaluateOfficialMultiCompleteness(
  [{ entity: "Qwen" }, { entity: "Ling" }],
  { Qwen: true, Ling: false },
  ["Qwen", "Ling"],
  true
);
assert.equal(dualMissing.ok, false);
assert.ok(dualMissing.missing.includes("Ling"));


const lingOnlyCoerce = coerceOfficialPlanAfterPlanner(
  { strategy: "general", entity: "", queries: [], steps: [], reason: "" },
  {
    message: "上 Ling 官网看看",
    history: [
      { role: "user", content: "Qwen 官网定价多少" },
      { role: "assistant", content: "通义千问官网…" },
    ],
    uiLang: "zh",
  }
);
assert.ok(lingOnlyCoerce.coerced);
assert.equal(lingOnlyCoerce.webPlan.strategy, "official");
assert.equal(lingOnlyCoerce.webPlan.entity, "Ling");
assert.notEqual(lingOnlyCoerce.webPlan.strategy, "official_multi");




const basePlan = {
  strategy: "general",
  entity: "",
  official_domain: "",
  official_urls: [],
  queries: ["a", "b"],
  steps: [],
  reason: "ok",
};

const lineJson = JSON.stringify(basePlan);
assert.equal(parsePlannerJson(lineJson).strategy, "general");

const prettyJson =
  "intro\n" +
  JSON.stringify(basePlan, null, 2) +
  "\noutro";
assert.equal(parsePlannerJson(prettyJson).strategy, "general");

const fenced = "说明：\n```json\n" + lineJson + "\n```\n";
assert.equal(parsePlannerJson(fenced).queries.length, 2);

const trailingCommaJson =
  '{"strategy":"general","entity":"","official_domain":"","official_urls":[],"queries":["a","b"],"steps":[],"reason":"ok",}';
const trailingParsed = parsePlannerJson(trailingCommaJson);
assert.equal(trailingParsed.strategy, "general");
assert.equal(trailingParsed.reason, "ok");
assert.equal(trailingParsed.queries.length, 2);

const commaInString = parsePlannerJson(
  '{"strategy":"general","entity":"","official_domain":"","official_urls":[],"queries":["a","b"],"steps":[],"reason":"a,}",}'
);
assert.equal(commaInString.reason, "a,}");

const bracketInString = parsePlannerJson(
  '{"strategy":"general","entity":"","official_domain":"","official_urls":[],"queries":["a,]"],"steps":[],"reason":"ok",}'
);
assert.equal(bracketInString.queries[0], "a,]");

const nested = JSON.stringify({
  ...basePlan,
  entity: 'brace { in string } still',
});
assert.equal(parsePlannerJson(nested).entity.includes("brace"), true);

assert.equal(parsePlannerJson("totally invalid"), null);

assert.equal(isRetryablePlannerError("parse"), true);
assert.equal(isRetryablePlannerError("strategy"), true);
assert.equal(isRetryablePlannerError("timeout"), false);

const g = validateWebResearchPlan(
  {
    strategy: "general",
    entity: "news",
    queries: ["a", "b"],
    reason: "news",
  },
  ""
);
assert.equal(g.ok, true);

const o = validateWebResearchPlan(
  {
    strategy: "official",
    entity: "OpenRouter",
    official_domain: "openrouter.ai",
    official_urls: ["https://openrouter.ai/docs"],
    queries: ["pricing", "models"],
    reason: "vendor docs",
  },
  ""
);
assert.equal(o.ok, true);
assert.ok(o.plan.queries.length >= 2);

const ctrl = validateWebResearchPlan(
  {
    strategy: "official",
    entity: "X\u0007Y",
    official_domain: "127.0.0.1",
    official_urls: [
      "https://evil.com/x",
      "https://openrouter.ai/docs",
      "http://openrouter.ai/bad",
    ],
    queries: ["a", "b", "c", "d"],
    reason: "x".repeat(80),
  },
  "openrouter.ai"
);
assert.equal(ctrl.ok, true);
assert.equal(ctrl.plan.official_domain, "");
assert.ok(ctrl.plan.queries.length <= 3);
assert.ok(ctrl.plan.queries.every((q) => q.length <= 200));
assert.ok(ctrl.plan.reason.length <= 40);
assert.ok(ctrl.plan.official_urls.length <= 1);
assert.ok(!ctrl.plan.official_urls.some((u) => u.includes("evil.com")));

assert.equal(isTier2WebResearchEnabled({}), true);
assert.equal(isTier2WebResearchEnabled({ OFFICIAL_WEB_PLANNER: "0" }), false);

const planSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/web-research-plan.js"),
  "utf8"
);
assert.ok(!planSrc.includes("plannerEnabled"));
assert.ok(planSrc.includes("PLANNER_RETRY_MIN_MS"));
assert.ok(planSrc.includes("max_tokens: 480"));
assert.ok(/docs|FAQ|limits/i.test(planSrc));
assert.ok(planSrc.includes("超大 JSON") || planSrc.toLowerCase().includes("bulk json"));

let chatCalls = 0;
const goodLine = JSON.stringify(basePlan);
const planned = await runWebResearchPlanner(
  { OPENAI_API_KEY: "test-key" },
  { message: "openrouter free models", uiLang: "zh" },
  {
    plannerTarget: { modelId: "m", baseUrl: "https://example.invalid", apiKeyEnv: "OPENAI_API_KEY" },
    plannerApiKey: "test-key",
    chatCompletions: async () => {
      chatCalls++;
      const content = chatCalls === 1 ? "not-json\n{broken" : goodLine;
      return { data: { choices: [{ message: { content } }] } };
    },
  }
);
assert.equal(planned.ok, true);
assert.equal(chatCalls, 2);

let timeoutCalls = 0;
const timeoutPlan = await runWebResearchPlanner(
  { OPENAI_API_KEY: "test-key" },
  { message: "q", uiLang: "en" },
  {
    plannerTarget: { modelId: "m", baseUrl: "https://example.invalid", apiKeyEnv: "OPENAI_API_KEY" },
    plannerApiKey: "test-key",
    chatCompletions: async () => {
      timeoutCalls++;
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    },
  }
);
assert.equal(timeoutPlan.ok, false);
assert.equal(timeoutPlan.error, "timeout");
assert.equal(timeoutCalls, 1);


let historyContent = "";
const lastFourOnly = await runWebResearchPlanner(
  { OPENAI_API_KEY: "test-key" },
  {
    message: "article-1 免费现在还有吗",
    uiLang: "zh",
    history: [
      { role: "user", content: "DROP_OLD_1" },
      { role: "assistant", content: "DROP_OLD_2" },
      { role: "user", content: "openrouter上particle-1:free的免费额度" },
      { role: "assistant", content: "见 openrouter.ai 文档" },
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
    ],
  },
  {
    plannerTarget: {
      modelId: "m",
      baseUrl: "https://example.invalid",
      apiKeyEnv: "OPENAI_API_KEY",
    },
    plannerApiKey: "test-key",
    chatCompletions: async (opts) => {
      historyContent = opts.messages[1].content;
      return {
        data: {
          choices: [{ message: { content: goodLine } }],
        },
      };
    },
  }
);
assert.equal(lastFourOnly.ok, true);
assert.ok(historyContent.includes("近期对话"));
assert.ok(/openrouter/i.test(historyContent));
assert.ok(historyContent.includes("用户问题："));
assert.ok(historyContent.includes("article-1"));
assert.equal((historyContent.match(/用户：|助手：/g) || []).length, 4);
assert.ok(!historyContent.includes("DROP_OLD_1"));
assert.ok(!historyContent.includes("DROP_OLD_2"));

const longRun = "x".repeat(400);
const truncatePlanned = await runWebResearchPlanner(
  { OPENAI_API_KEY: "test-key" },
  {
    message: "截断测试",
    uiLang: "zh",
    history: [
      { role: "user", content: longRun },
      { role: "assistant", content: "ok" },
    ],
  },
  {
    plannerTarget: {
      modelId: "m",
      baseUrl: "https://example.invalid",
      apiKeyEnv: "OPENAI_API_KEY",
    },
    plannerApiKey: "test-key",
    chatCompletions: async (opts) => {
      historyContent = opts.messages[1].content;
      return {
        data: {
          choices: [{ message: { content: goodLine } }],
        },
      };
    },
  }
);
assert.equal(truncatePlanned.ok, true);
assert.ok(!historyContent.includes(longRun));
assert.ok(historyContent.includes("x".repeat(300)));
assert.ok(!historyContent.includes("x".repeat(301)));

assert.ok(planSrc.includes("结合近期对话") || planSrc.includes("recent conversation"));
assert.ok(planSrc.includes("general") && (planSrc.includes("不要猜官网") || planSrc.toLowerCase().includes("do not guess")));

const aiAssist = fs.readFileSync(path.join(root, "agent/public/ai-assist.js"), "utf8");
const webIdx = [...aiAssist.matchAll(/\/api\/llm-websearch/g)].map((m) => m.index);
assert.equal(webIdx.length, 3, "three llm-websearch calls");
for (const idx of webIdx) {
  const slice = aiAssist.slice(idx, idx + 700);
  assert.ok(/history:\s*reqBody\.history/.test(slice), "history near websearch call");
}
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
assert.ok(html.includes("ai-assist.js?v=20261226webintel-postjson-fn"));


assert.ok(planSrc.includes("collections/free-models") || planSrc.includes("集合") || planSrc.includes("列表"));
assert.ok(/FAQ/i.test(planSrc));

const targetA = {
  modelId: "qwen3.8-flash",
  baseUrl: "https://example.invalid",
  apiKeyEnv: "OPENAI_API_KEY",
};
const targetB = {
  modelId: "deepseek-flash",
  baseUrl: "https://example.invalid",
  apiKeyEnv: "OPENAI_API_KEY",
};
const modelsCalled = [];
let fbCalls = 0;
const fallbackPlan = await runWebResearchPlanner(
  {},
  { message: "quota", uiLang: "zh" },
  {
    plannerTargets: [targetA, targetB],
    plannerApiKey: "test-key",
    chatCompletions: async (opts) => {
      fbCalls += 1;
      modelsCalled.push(opts.model);
      if (opts.model === "qwen3.8-flash") {
        const e = new Error("aborted");
        e.name = "AbortError";
        throw e;
      }
      return { data: { choices: [{ message: { content: goodLine } }] } };
    },
  }
);
assert.equal(fallbackPlan.ok, true);
assert.equal(fallbackPlan.model, "deepseek-flash");
assert.equal(fbCalls, 2);
assert.deepEqual(modelsCalled, ["qwen3.8-flash", "deepseek-flash"]);

const targetC = {
  modelId: "third-model",
  baseUrl: "https://example.invalid",
  apiKeyEnv: "OPENAI_API_KEY",
};
let triCalls = 0;
const triModels = [];
const triFail = await runWebResearchPlanner(
  {},
  { message: "q", uiLang: "zh" },
  {
    plannerTargets: [targetA, targetB, targetC],
    plannerApiKey: "test-key",
    chatCompletions: async (opts) => {
      triCalls += 1;
      triModels.push(opts.model);
      return { ok: false, error: "请求超时", data: null };
    },
  }
);
assert.equal(triFail.ok, false);
assert.equal(triFail.error, "timeout");
assert.equal(triCalls, 2);
assert.deepEqual(triModels, ["qwen3.8-flash", "deepseek-flash"]);

const noKeyTargets = [
  { modelId: "no-key-model", baseUrl: "https://x", apiKeyEnv: "MISSING_ENV" },
  targetB,
];
let skipCalls = 0;
const skipKey = await runWebResearchPlanner(
  { OPENAI_API_KEY: "k" },
  { message: "q", uiLang: "zh" },
  {
    plannerTargets: noKeyTargets,
    chatCompletions: async (opts) => {
      skipCalls += 1;
      assert.equal(opts.model, "deepseek-flash");
      return { data: { choices: [{ message: { content: goodLine } }] } };
    },
  }
);
assert.equal(skipKey.ok, true);
assert.equal(skipKey.model, "deepseek-flash");
assert.equal(skipCalls, 1);


const plannerDepsBase = {
  plannerTarget: {
    modelId: "m",
    baseUrl: "https://example.invalid",
    apiKeyEnv: "OPENAI_API_KEY",
  },
  plannerApiKey: "test-key",
};

let ccCalls = 0;
const timeoutCc = await runWebResearchPlanner(
  {},
  { message: "x", uiLang: "zh" },
  {
    ...plannerDepsBase,
    chatCompletions: async () => {
      ccCalls += 1;
      return { ok: false, error: "请求超时", data: null };
    },
  }
);
assert.equal(timeoutCc.ok, false);
assert.equal(timeoutCc.error, "timeout");
assert.equal(timeoutCc.fallback, true);
assert.equal(ccCalls, 1);

ccCalls = 0;
const reasoningCc = await runWebResearchPlanner(
  {},
  { message: "x", uiLang: "zh" },
  {
    ...plannerDepsBase,
    chatCompletions: async () => {
      ccCalls += 1;
      return {
        ok: false,
        reasoningOnly: true,
        skippableReason: "reasoning_only",
        error: "reasoning_only",
      };
    },
  }
);
assert.equal(reasoningCc.ok, false);
assert.equal(reasoningCc.error, "reasoning_only");
assert.equal(ccCalls, 1);

ccCalls = 0;
const lengthCc = await runWebResearchPlanner(
  {},
  { message: "x", uiLang: "zh" },
  {
    ...plannerDepsBase,
    chatCompletions: async () => {
      ccCalls += 1;
      return {
        ok: false,
        skippableReason: "length_truncated",
        error: "finish=length · 内容被截断",
        data: null,
      };
    },
  }
);
assert.equal(lengthCc.ok, false);
assert.equal(lengthCc.error, "length_truncated");
assert.equal(ccCalls, 1);

ccCalls = 0;
const httpCc = await runWebResearchPlanner(
  {},
  { message: "x", uiLang: "zh" },
  {
    ...plannerDepsBase,
    chatCompletions: async () => {
      ccCalls += 1;
      return { ok: false, error: "HTTP 500 upstream boom", data: null };
    },
  }
);
assert.equal(httpCc.ok, false);
assert.ok(/HTTP|500/i.test(httpCc.error));
assert.notEqual(httpCc.error, "parse");
assert.equal(ccCalls, 1);

const officialJson = JSON.stringify({
  strategy: "official",
  entity: "X",
  official_domain: "",
  official_urls: [],
  queries: ["a", "b"],
  steps: [],
  reason: "x",
});
ccCalls = 0;
const falseDataCc = await runWebResearchPlanner(
  {},
  { message: "x", uiLang: "zh" },
  {
    ...plannerDepsBase,
    chatCompletions: async () => {
      ccCalls += 1;
      return {
        ok: false,
        data: { choices: [{ message: { content: officialJson } }] },
        error: "upstream",
      };
    },
  }
);
assert.equal(falseDataCc.ok, false);
assert.notEqual(falseDataCc.error, "parse");
assert.equal(ccCalls, 1);




// --- web planner targets: policy order, filter free, no deepseek unshift ---
{
  const realDateNow = Date.now;
  const offHoursNow = new Date("2026-12-20T12:00:00Z").getTime(); // Sunday 20:00 Asia/Shanghai
  const mkWebModel = (modelId, extra = {}) => ({
    id: modelId,
    label: modelId,
    modelId,
    baseUrl: "https://example.invalid/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    tier: 2,
    order: 9,
    enabled: true,
    ...extra,
  });
  const mkKv = (models, runtime = {}) => {
    const payload = JSON.stringify({ models, updatedAt: offHoursNow, t1m: true });
    return {
      async get(key, type) {
        if (key === LLM_MODELS_KV_KEY) return payload;
        const prefix = "hzdv:model_runtime_v1:";
        if (key.startsWith(prefix)) {
          const id = key.slice(prefix.length);
          const entry = runtime[id];
          if (!entry) return null;
          return type === "json" ? entry : JSON.stringify(entry);
        }
        return null;
      },
      async put() {
        throw new Error("kv write blocked");
      },
    };
  };

  const qwen = mkWebModel("qwen3.8-flash", { order: 1 });
  const deepseek = mkWebModel("deepseek-flash", { order: 2 });
  const minimax = mkWebModel("minimax-m3.1-flash", { order: 3 });
  const gemini = mkWebModel("gemini-3-flash-preview", { order: 4 });
  const free = mkWebModel(POLICY_MODEL_IDS.free[0], { order: 5 });

  const helperInput = [
    { modelId: "qwen3.8-flash", apiKeyEnv: "OPENAI_API_KEY" },
    { modelId: POLICY_MODEL_IDS.free[0], apiKeyEnv: "OPENAI_API_KEY" },
    { modelId: "deepseek-flash", apiKeyEnv: "DEEPSEEK_API_KEY" },
    { modelId: "minimax-m3.1-flash", apiKeyEnv: "OPENAI_API_KEY" },
    { modelId: "gemini-3-flash-preview", apiKeyEnv: "OPENAI_API_KEY" },
  ];
  assert.deepEqual(
    prioritizeWebPlannerTargets(helperInput, {
      OPENAI_API_KEY: "k",
      DEEPSEEK_API_KEY: "d",
    }).map((m) => m.modelId),
    ["qwen3.8-flash", "deepseek-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
  );
  assert.deepEqual(
    prioritizeWebPlannerTargets(helperInput, { OPENAI_API_KEY: "k" }).map(
      (m) => m.modelId
    ),
    ["qwen3.8-flash", "deepseek-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
  );

  try {
    Date.now = () => offHoursNow;
    const paidEnv = { OPENAI_API_KEY: "k" };
    const primary = await pickWebPlannerTargets(
      paidEnv,
      mkKv([qwen, deepseek, minimax, gemini, free])
    );
    assert.deepEqual(
      primary.map((m) => m.modelId),
      ["deepseek-flash", "qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
    );
    assert.ok(
      !primary.some((m) => POLICY_MODEL_IDS.free.includes(m.modelId)),
      "free model filtered from web planner targets"
    );

    const missing = await pickWebPlannerTargets(paidEnv, mkKv([qwen, minimax, gemini]));
    assert.deepEqual(
      missing.map((m) => m.modelId),
      ["qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
    );

    const disabled = await pickWebPlannerTargets(
      paidEnv,
      mkKv([qwen, { ...deepseek, enabled: false }, minimax, gemini])
    );
    assert.deepEqual(
      disabled.map((m) => m.modelId),
      ["qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
    );

    const noKeyDeepseek = await pickWebPlannerTargets(
      paidEnv,
      mkKv([
        qwen,
        { ...deepseek, apiKeyEnv: "DEEPSEEK_API_KEY" },
        minimax,
        gemini,
      ])
    );
    assert.equal(noKeyDeepseek[0].modelId, "deepseek-flash");
    assert.deepEqual(
      noKeyDeepseek.map((m) => m.modelId),
      ["deepseek-flash", "qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
    );


    const businessNow = new Date("2026-12-16T02:00:00Z").getTime(); // Tuesday 10:00 Asia/Shanghai
    Date.now = () => businessNow;
    const bizPrimary = await pickWebPlannerTargets(
      { OPENAI_API_KEY: "k", DEEPSEEK_API_KEY: "d" },
      mkKv([qwen, deepseek, minimax, gemini, free])
    );
    assert.deepEqual(
      bizPrimary.map((m) => m.modelId),
      [
        "qwen3.8-flash",
        "minimax-m3.1-flash",
        "gemini-3-flash-preview",
        "deepseek-flash",
      ]
    );

    Date.now = () => offHoursNow;
    const cooled = await pickWebPlannerTargets(
      paidEnv,
      mkKv([qwen, deepseek, minimax, gemini], {
        "deepseek-flash": { cooldown_until: offHoursNow + 60000 },
      })
    );
    assert.deepEqual(
      cooled.map((m) => m.modelId),
      ["qwen3.8-flash", "minimax-m3.1-flash", "gemini-3-flash-preview"]
    );
  } finally {
    Date.now = realDateNow;
  }
}

const chatSrc = fs.readFileSync(path.join(root, "agent/functions/api/llm-chat.js"), "utf8");
assert.ok(chatSrc.includes("官网直读") || chatSrc.includes("Official direct read"));
assert.ok(/冲突|conflict/i.test(chatSrc));
assert.ok(/不要凭搜索|do not guess/i.test(chatSrc));
assert.ok(/hasWeb \? 0 : hasCatalog \? 0\.1 : 0\.3/.test(chatSrc));
assert.ok(planSrc.includes("requests per day") || /requests per day/i.test(planSrc));
assert.ok(/rate limits|rate limit/i.test(planSrc));

console.log("test_web_research_plan.mjs OK");


