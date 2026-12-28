import assert from "node:assert/strict";
import {
  classifyMaterialTier,
  measureVisibleMainArticlePlain,
  isPublishQualityWeak,
  buildOfficialPageText,
} from "../../agent/functions/lib/official-web-static-extract.js";
import { isOfficialIndexUrl } from "../../agent/functions/lib/official-web-recency.js";
import { isJsShellText } from "../../agent/functions/lib/official-web-fetch.js";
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
const rootUrl = "https://example.test/";

// R1
const htmlR1 = "<html><body>" + longArticle + "</body></html>";
assert.equal(isOfficialIndexUrl(rootUrl), false);
assert.equal(
  classifyMaterialTier({
    url: rootUrl,
    contentType: "text/html",
    visibleMainArticlePlain: measureVisibleMainArticlePlain(htmlR1),
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "substantive"
);

// R2 weak root snippet
const builtR2 = buildOfficialPageText(
  { raw: metaOnly, contentType: "text/html", url: rootUrl },
  isJsShellText
);
assert.equal(
  classifyMaterialTier({
    url: rootUrl,
    contentType: "text/html",
    visibleMainArticlePlain: builtR2.visibleMainArticlePlain,
    ldJsonArticleBodyLen: builtR2.ldJsonArticleBodyLen,
    feedParsed: false,
  }),
  "snippet"
);
assert.equal(isOfficialIndexUrl(rootUrl), false);
assert.equal(
  isPublishQualityWeak({
    ok: true,
    materialTier: "snippet",
    visibleLen: builtR2.visibleMainArticlePlain,
    ldJsonArticleBodyLen: builtR2.ldJsonArticleBodyLen,
    extractSources: builtR2.extractSources,
    feedParsed: false,
    text: builtR2.text,
  }),
  true
);
assert.equal(isOfficialIndexUrl("https://example.test/blog"), true);

// D1
const deepUrl = "https://example.test/article?id=99";
const shallow = [
  rootUrl,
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
const fetchImplD2 = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (init && init.redirect === "manual") {
    fetched.push(String(url));
  }
  const html = String(url).includes("article?id=99") ? articleHtml : metaOnly;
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

const out = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: shallow,
    queries: ["latest release"],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: fetchImplD2,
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

// R3/R4: weak root + dated feed (正文>=100) → merge 含根 URL、feed URL、日期句
const feedUrl = "https://example.test/feed.atom";
const feedDate = "2026-01-15";
const feedBody =
  '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry>' +
  "<title>Latest</title><summary>" +
  feedDate +
  " " +
  "官方条目摘要正文。. ".repeat(55) +
  "</summary><link href=\"" +
  feedUrl +
  '"/></entry></feed>';

const fetchR34 = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (!init || !init.redirect) return { ok: false };
  const u = String(url);
  if (u.includes("feed.atom")) {
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "application/atom+xml" : null) },
      arrayBuffer: async () => new TextEncoder().encode(feedBody).buffer,
    };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
    arrayBuffer: async () => new TextEncoder().encode(metaOnly).buffer,
  };
};

const outR34 = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [rootUrl, feedUrl],
    queries: [],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: fetchR34,
    maxResults: 5,
    searchDepth: "basic",
  }
);
const secR34 = outR34.partialSections.directSection || "";
const urlsR34 = outR34.official && outR34.official.urls;
assert.ok(
  Array.isArray(urlsR34) && urlsR34.includes("https://example.test/"),
  "R3/R4: exact root https://example.test/ in official.urls"
);
assert.ok(
  urlsR34.includes("https://example.test/feed.atom"),
  "R3/R4: exact feed https://example.test/feed.atom in official.urls"
);
assert.match(
  secR34,
  /【官网直查】URL：https:\/\/example\.test\/(?:\s|$)/m,
  "R3/R4: root URL line exact, not feed.atom prefix"
);
assert.match(
  secR34,
  /【官网直查】URL：https:\/\/example\.test\/feed\.atom(?:\s|$)/m,
  "R3/R4: feed URL line exact"
);
assert.ok(secR34.includes(feedDate), "R3/R4: feed date sentence preserved");

// T: 长 substantive + 带日期 index/feed，按段 cap 后仍保留 dated index 句
const longPostUrl = "https://example.test/posts/aaa-bbb-ccc";
const dateT = "2026-12-01";
const hugeArticle =
  "<html><body><article>" + "旧科长文。. ".repeat(600) + " 2009-03-03 </article></body></html>";
const feedT =
  '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Idx</title><summary>' +
  dateT +
  " " +
  "索引条目说明。. ".repeat(50) +
  "</summary></entry></feed>";

const fetchT = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (!init || !init.redirect) return { ok: false };
  const u = String(url);
  if (u.includes("feed.atom")) {
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "application/atom+xml" : null) },
      arrayBuffer: async () => new TextEncoder().encode(feedT).buffer,
    };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
    arrayBuffer: async () => new TextEncoder().encode(hugeArticle).buffer,
  };
};

const outT = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [feedUrl, longPostUrl],
    queries: [],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: fetchT,
    maxResults: 5,
    searchDepth: "basic",
  }
);
const secT = outT.partialSections.directSection || "";
assert.ok(secT.includes(dateT), "T: dated index/feed line survives per-segment cap");

// W: 全 weak → 无直查，必须有【材料说明】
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
  results: [{ url: rootUrl, title: "home", content: "home" }],
});
const outW = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [rootUrl],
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
assert.ok(/【材料说明】/.test(webCtx));

console.log("test_official_home_root_tier.mjs OK");