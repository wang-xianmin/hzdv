import assert from "node:assert/strict";
import {
  classifyMaterialTier,
  measureVisibleMainArticlePlain,
  isPublishQualityWeak,
} from "../../agent/functions/lib/official-web-static-extract.js";
import { isOfficialIndexUrl, hasDeepIdQuery } from "../../agent/functions/lib/official-web-recency.js";
import {
  listOfficialFetchCandidates,
  runOfficialWebPath,
  buildWebCtxFromParts,
  WebsearchBudget,
} from "../../agent/functions/lib/official-web-run.js";

const longArticle = "<article>" + "正文。. ".repeat(80) + "</article>";
const metaOnly =
  "<html><head><meta name=\"description\" content=\"" +
  "简介。. ".repeat(50) +
  "\"/></head><body><title>Home</title></body></html>";

// R1
const htmlR1 = "<html><body>" + longArticle + "</body></html>";
assert.equal(isOfficialIndexUrl("https://example.test/"), false);
assert.equal(
  classifyMaterialTier({
    url: "https://example.test/",
    contentType: "text/html",
    visibleMainArticlePlain: measureVisibleMainArticlePlain(htmlR1),
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "substantive"
);

// R2 weak root snippet
assert.equal(
  classifyMaterialTier({
    url: "https://example.test/",
    contentType: "text/html",
    visibleMainArticlePlain: 0,
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "snippet"
);
assert.equal(isOfficialIndexUrl("https://example.test/blog"), true);

// D1
const deepUrl = "https://example.test/article?id=99";
const shallow = [
  "https://example.test/",
  "https://example.test/blog",
  "https://example.test/news?page=2",
  deepUrl,
];
const searchRows = shallow.map((url) => ({ url, title: "t", content: "c" }));
searchRows.push({
  url: deepUrl,
  title: "2026-02-01 release",
  content: "2026-02-01",
});
const cand = listOfficialFetchCandidates(
  shallow,
  searchRows,
  "example.test",
  4,
  { authoritativeQuestion: true }
);
const di = cand.indexOf(deepUrl);
assert.ok(di >= 0 && di <= 1, "deep must be at index 0 or 1, got " + di);

function dohOk() {
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 1, data: "93.184.216.34" }],
    }),
  };
}

// D2: slot 0 weak meta root, must fetch deepUrl
const articleHtml =
  "<html><body><article>" + "深页正文。. ".repeat(80) + "</article></body></html>";
const fetched = [];
const fetchImpl = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (init && init.redirect === "manual") {
    const u = String(url);
    fetched.push(u);
  }
  const html =
    String(url).includes("article?id=99") ? articleHtml : metaOnly;
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
    arrayBuffer: async () => new TextEncoder().encode(html).buffer,
  };
};

const hook = globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => ({
  ok: true,
  results: searchRows,
});

const budget = new WebsearchBudget(60000);
const notes = [];
const out = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: shallow,
    queries: ["latest release"],
  },
  {
    budget,
    notes,
    uiLang: "zh",
    fetchImpl,
    maxResults: 5,
    searchDepth: "basic",
    message: "最新旗舰型号发布",
  }
);
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = hook;

assert.ok(
  fetched.filter((u) => u.includes("article?id=99")).length >= 1,
  "D2: deepUrl must be fetched"
);
assert.ok(out.partialSections.directSection.includes(deepUrl));

// W: all weak → no direct section
const weakOnly = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
    arrayBuffer: async () => new TextEncoder().encode(metaOnly).buffer,
  };
};
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => ({
  ok: true,
  results: [{ url: "https://example.test/", title: "home", content: "home" }],
});
const outW = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: ["https://example.test/"],
    queries: ["q"],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: weakOnly,
    maxResults: 5,
    searchDepth: "basic",
    message: "x",
  }
);
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = hook;
const webCtx = buildWebCtxFromParts(outW.partialSections, null, "zh", "zh");
assert.ok(!/【官网直查】/.test(webCtx));
assert.ok(/【材料说明】/.test(webCtx) || outW.partialSections.searchSection);

console.log("test_official_home_root_tier.mjs OK");