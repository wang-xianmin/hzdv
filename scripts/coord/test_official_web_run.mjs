import assert from "node:assert/strict";
import {
  WebsearchBudget,
  runOfficialWebPath,
  officialStepTimeoutMs,
  GENERAL_FALLBACK_RESERVE_MS,
  OFFICIAL_MIN_STEP_MS,
} from "../../agent/functions/lib/official-web-run.js";
import { clampWebCtx, buildOfficialWebPack, WEB_CTX_HARD_CAP } from "../../agent/functions/lib/official-web-ctx.js";
import { buildWebCtxFromParts } from "../../agent/functions/lib/official-web-run.js";

const budget = new WebsearchBudget(28000);
const notes = [];

const empty = await runOfficialWebPath(
  {},
  { strategy: "official", official_domain: "", entity: "", queries: [] },
  { budget, notes, uiLang: "zh" }
);
assert.equal(empty.ok, false);
assert.equal(empty.official.fallback, true);

const fakeBudget = {
  deadline: Date.now() + 5000,
  remaining() {
    return Math.max(0, this.deadline - Date.now());
  },
};
const tmoNoMaterial = officialStepTimeoutMs(fakeBudget, false, 8000);
assert.ok(tmoNoMaterial <= 5000 - GENERAL_FALLBACK_RESERVE_MS + 100);
assert.ok(tmoNoMaterial >= OFFICIAL_MIN_STEP_MS || tmoNoMaterial === 0);

const direct = {
  ok: true,
  url: "https://docs.example.com/p",
  fetchedAt: 1,
  text: "body",
};
const sp = {
  ok: true,
  results: [{ title: "t", url: "https://docs.example.com/s", content: "c" }],
};
const webCtx = buildWebCtxFromParts(
  { directSection: "【官网直查】x", searchSection: "【官网搜索】y" },
  null,
  "zh",
  "zh"
);
const webPack = buildOfficialWebPack(direct, [sp]);
assert.ok(clampWebCtx(webCtx).length <= WEB_CTX_HARD_CAP);
assert.ok(webPack.results.length <= 8);


import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isLikelyOfficialDiscoverResult,
  buildDiscoverOfficialQueries,
} from "../../agent/functions/lib/official-web-run.js";
import {
  collectBrandDiscoverPhrases,
  seedDomainMatchesEntity,
  officialBrandSeedDomains,
} from "../../agent/functions/lib/official-web-discover.js";
import { evaluateOfficialMultiCompleteness } from "../../agent/functions/lib/official-web-run.js";

const root2 = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runSrc = fs.readFileSync(
  path.join(root2, "agent/functions/lib/official-web-run.js"),
  "utf8"
);
assert.ok(runSrc.includes("isLikelyOfficialDiscoverResult"));

const orTitle = { title: "OpenRouter — Official Site", content: "" };
assert.equal(isLikelyOfficialDiscoverResult("openrouter.ai", "OpenRouter", orTitle), true);
assert.equal(
  isLikelyOfficialDiscoverResult("docs.openrouter.ai", "OpenRouter", {
    title: "OpenRouter Docs",
    content: "",
  }),
  true
);
assert.equal(
  isLikelyOfficialDiscoverResult("tavily.com", "OpenRouter", {
    title: "OpenRouter official",
    content: "",
  }),
  false
);
assert.equal(
  isLikelyOfficialDiscoverResult("tavily.com", "Particle-1", {
    title: "Particle-1 official website",
    content: "",
  }),
  false
);
assert.equal(
  isLikelyOfficialDiscoverResult("aliyun.com", "阿里云", {
    title: "阿里云-官方网站",
    content: "欢迎",
  }),
  true
);
assert.equal(
  isLikelyOfficialDiscoverResult("example.com", "阿里云", {
    title: "无关页面",
    content: "test",
  }),
  false
);
assert.equal(isLikelyOfficialDiscoverResult("", "OpenRouter", orTitle), false);
assert.equal(isLikelyOfficialDiscoverResult("openrouter.ai", "", orTitle), false);


assert.equal(
  isLikelyOfficialDiscoverResult("inclusionai.com", "Ling-3.1-flash", {
    title: "Ling official",
    content: "inclusionAI",
  }),
  true,
  "inclusionai×Ling must pass via brand alias"
);
assert.equal(
  isLikelyOfficialDiscoverResult("awamihasaling.org", "Ling-3.1-flash", {
    title: "Ling official",
    content: "ling",
  }),
  false,
  "substring ling in awamihasaling must not pass segment gate"
);
assert.equal(
  isLikelyOfficialDiscoverResult("threejs.org", "three", {
    title: "three.js official",
    content: "",
  }),
  false
);
assert.equal(
  isLikelyOfficialDiscoverResult("threejs.org", "三者的官网", {
    title: "Official",
    content: "three",
  }),
  false
);


const lingPhrases = collectBrandDiscoverPhrases(
  "上 Ling 官网看看",
  [
    { role: "user", content: "Qwen 官网定价多少" },
    { role: "assistant", content: "通义千问官网…" },
  ],
  ["Ling"]
);
assert.ok(!/inclusion/i.test(lingPhrases.join(" ")), "blob must not add inclusion via collectBrand alone");
const lingQueries = buildDiscoverOfficialQueries("Ling", lingPhrases);
assert.ok(
  lingQueries.some((q) => /inclusionai/i.test(q)),
  "Ling discover must include inclusionAI query even when user only says Ling"
);


assert.equal(seedDomainMatchesEntity("Ling", "inclusionai.com"), true);
assert.equal(seedDomainMatchesEntity("Ling", "dashscope.aliyun.com"), false);
assert.equal(seedDomainMatchesEntity("Ling", "openrouter.ai"), false);
assert.equal(seedDomainMatchesEntity("Ling", "try-qwen-ai.com"), false);
const lingSeeds = officialBrandSeedDomains("Ling-3.1-flash");
assert.ok(lingSeeds.includes("developer.ant-ling.com"));
assert.ok(lingSeeds.includes("inclusionai.com"));
assert.notDeepEqual(lingSeeds, ["inclusionai.com"]);

const r3Multi = evaluateOfficialMultiCompleteness(
  [{ entity: "Qwen" }, { entity: "Ling" }],
  { Qwen: true, Ling: false },
  [],
  true
);
assert.equal(r3Multi.ok, false);
assert.ok(r3Multi.missing.includes("Ling"));




{
  const dohOk = () => ({
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 1, data: "93.184.216.34" }],
    }),
  });
  let hops = 0;
  const fetchR = async (url, init) => {
    const u = String(url);
    if (u.includes("dns-query")) return dohOk();
    if (init && init.redirect === "manual" && u.includes("dashscope.aliyun.com")) {
      return {
        ok: true,
        status: 301,
        headers: { get: (k) => (k === "location" ? "https://help.aliyun.com/lingma/code" : null) },
      };
    }
    if (u.includes("lingma")) {
      hops += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "text/html" },
        arrayBuffer: async () =>
          new TextEncoder().encode("<html><title>通义灵码</title></html>").buffer,
      };
    }
    return { ok: false, status: 404 };
  };
  const unrelated = await runOfficialWebPath(
    {},
    {
      strategy: "official",
      official_domain: "dashscope.aliyun.com",
      official_urls: ["https://dashscope.aliyun.com/"],
      entity: "Qwen",
      queries: [],
    },
    {
      budget: new WebsearchBudget(60000),
      notes: [],
      uiLang: "zh",
      message: "Qwen 系列的旗舰模型是哪个？",
      fetchImpl: fetchR,
      maxResults: 3,
      searchDepth: "basic",
    }
  );
  const ds = (unrelated.partialSections && unrelated.partialSections.directSection) || "";
  assert.ok(!ds.includes("【官网直查】"));
}

console.log("test_official_web_run.mjs OK");
