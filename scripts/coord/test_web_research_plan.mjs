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
} from "../../agent/functions/lib/web-research-plan.js";
import { WEBSEARCH_TOTAL_MS } from "../../agent/functions/api/llm-websearch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

assert.ok(PLANNER_TIMEOUT_MS <= 8000);
assert.ok(PLANNER_RETRY_MIN_MS >= 1500);
assert.ok(WEBSEARCH_TOTAL_MS >= 25000 && WEBSEARCH_TOTAL_MS <= 30000);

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

console.log("test_web_research_plan.mjs OK");
