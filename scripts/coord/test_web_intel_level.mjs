import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebsearchBudget } from "../../agent/functions/lib/official-web-run.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const path = (rel) => pathToFileURL(join(root, rel)).href;

const {
  resolveWebIntelLevel,
  isAiModelSupplementaryQuestion,
  buildWebIntelLevel2SupplementaryQuery,
} = await import(path("agent/functions/lib/web-intel-level.js"));

assert.equal(resolveWebIntelLevel({}), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: null }), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 99 }), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 0 }), 0);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 1 }), 1);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 2 }), 2);

const hfBan = /Hugging Face|huggingface|模型卡|arXiv/i;

const planQwen = { entity: "Qwen" };
const msgPricing = "Qwen API 定价";
assert.equal(isAiModelSupplementaryQuestion(msgPricing, planQwen), false);
const qPricing = buildWebIntelLevel2SupplementaryQuery(msgPricing, planQwen);
assert.notEqual(qPricing, msgPricing);
assert.ok(!hfBan.test(qPricing), "pricing supplementary: " + qPricing);

const planLing = { entity: "Ling" };
const msgSite = "Ling 官网";
assert.equal(isAiModelSupplementaryQuestion(msgSite, planLing), false);
const qSite = buildWebIntelLevel2SupplementaryQuery(msgSite, planLing);
assert.notEqual(qSite, msgSite);
assert.ok(!hfBan.test(qSite), "官网 supplementary: " + qSite);

const planDual = { entity: "Ling", vendors: ["Qwen"] };
const msgBench = "Ling-1T 和 Qwen Max 编程能力";
assert.equal(isAiModelSupplementaryQuestion(msgBench, planDual), true);
const qBench = buildWebIntelLevel2SupplementaryQuery(msgBench, planDual);
assert.notEqual(qBench, msgBench);
assert.match(qBench, /Hugging Face|huggingface/i);

const ORIGINAL_MARKER = "WEBINTEL_TEST_ORIGINAL_FALLBACK";
const SUPP_MARKER = "WEBINTEL_TEST_SUPPLEMENTARY_HF";

function makeRunCtx(systemSettings) {
  const notes = [];
  return {
    uiLang: "zh",
    replyLang: "zh",
    notes,
    budget: new WebsearchBudget(28000),
    maxResults: 5,
    searchDepth: "basic",
    refineRules: null,
    systemSettings,
    message: msgBench,
  };
}

async function runOfficialFallbackPipeline(webIntelLevel) {
  const tavilyCalls = [];
  const prevGeneral = globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
  const prevSearch = globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
  globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY = async (_env, query) => {
    tavilyCalls.push({ query: String(query), kind: "general", opts: {} });
    return {
      ok: true,
      query: String(query),
      results: [{ title: ORIGINAL_MARKER, url: "https://example.com/orig", content: "" }],
      latencyMs: 2,
      source: "tavily",
    };
  };
  globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = async (_env, query, opts) => {
    tavilyCalls.push({ query: String(query), kind: "supplementary", opts: opts || {} });
    return {
      ok: true,
      query: String(query),
      results: [
        {
          title: SUPP_MARKER,
          url: "https://huggingface.co/webintel-test",
          content: "",
        },
      ],
      latencyMs: 1,
      source: "tavily",
    };
  };
  try {
    const { executeGeneralOnly, maybeApplyWebIntelLevel2Supplementary } = await import(
      path("agent/functions/api/llm-websearch.js")
    );
    const env = { TAVILY_API_KEY: "test-key" };
    const runCtx = makeRunCtx({ webIntelLevel, tavilyMaxResults: 5, tavilySearchDepth: 0 });
    let general = await executeGeneralOnly(env, msgBench, runCtx);
    general = await maybeApplyWebIntelLevel2Supplementary(
      env,
      msgBench,
      planDual,
      runCtx,
      general,
      true
    );
    return { general, tavilyCalls, webCtx: general.webCtx || "" };
  } finally {
    if (prevGeneral === undefined) delete globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
    else globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY = prevGeneral;
    if (prevSearch === undefined) delete globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
    else globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = prevSearch;
  }
}

const level1 = await runOfficialFallbackPipeline(1);
assert.equal(level1.tavilyCalls.length, 1, "level1 only general Tavily");
assert.equal(level1.tavilyCalls[0].query, msgBench);
assert.ok(level1.webCtx.includes(ORIGINAL_MARKER));
assert.ok(!level1.webCtx.includes(SUPP_MARKER));

const level2 = await runOfficialFallbackPipeline(2);
assert.equal(level2.tavilyCalls.length, 2, "level2 general + supplementary");
assert.equal(level2.tavilyCalls[0].query, msgBench);
assert.equal(level2.tavilyCalls[0].kind, "general");
assert.notEqual(level2.tavilyCalls[1].query, msgBench);
assert.equal(level2.tavilyCalls[1].kind, "supplementary");
assert.equal(level2.tavilyCalls[1].opts.includeDomains, undefined);
assert.ok(level2.webCtx.includes(ORIGINAL_MARKER));
assert.ok(level2.webCtx.includes(SUPP_MARKER));

let websearchTavilyCalls = 0;
const prevGeneral2 = globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
const prevSearch2 = globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY = async () => {
  websearchTavilyCalls += 1;
  throw new Error("searchTavily must not run at webIntelLevel 0");
};
globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = async () => {
  websearchTavilyCalls += 1;
  throw new Error("searchTavily must not run at webIntelLevel 0");
};
try {
  globalThis.__HZDV_COORD_TEST_SKIP_AUTH = true;
  const { onRequest } = await import(path("agent/functions/api/llm-websearch.js"));
  const req = new Request("https://example.com/api/llm-websearch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      phone: "13800000000",
      message: msgBench,
      forceWeb: true,
      systemSettings: { webIntelLevel: 0 },
    }),
  });
  const res = await onRequest({
    request: req,
    env: { TAVILY_API_KEY: "k" },
  });
  const body = await res.json();
  assert.equal(body.skipped, "web_off");
  assert.equal(websearchTavilyCalls, 0);
} finally {
  delete globalThis.__HZDV_COORD_TEST_SKIP_AUTH;
  if (prevGeneral2 === undefined) delete globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
  else globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY = prevGeneral2;
  if (prevSearch2 === undefined) delete globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
  else globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY = prevSearch2;
}

const { resolveWebContext } = await import(path("agent/functions/api/llm-chat.js"));
const chatOff = await resolveWebContext(
  {},
  msgBench,
  "zh",
  { force: true, systemSettings: { webIntelLevel: 0 } }
);
assert.equal(chatOff.skipped, "web_off");

console.log("test_web_intel_level.mjs OK");