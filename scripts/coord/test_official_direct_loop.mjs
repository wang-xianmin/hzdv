import assert from "node:assert/strict";
import {
  WebsearchBudget,
  runOfficialWebPath,
} from "../../agent/functions/lib/official-web-run.js";

function dohOk(url) {
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 1, data: "93.184.216.34" }],
    }),
  };
}

const articleHtml =
  "<html><body><article>" + "发布正文。. ".repeat(80) + "</article></body></html>";
const metaHtml =
  "<html><head><meta property=\"og:description\" content=\"" +
  "短介。. ".repeat(50) +
  "\"/></head><body><title>T</title></body></html>";

const hubUrl = "https://example.test/hub";
const postUrl = "https://example.test/blog/post";

let gets = 0;
function makeFetch(urlBehavior) {
  gets = 0;
  return async (url, init) => {
    if (String(url).includes("dns-query")) return dohOk(url);
    if (init && init.redirect === "manual") {
      gets += 1;
      const u = String(url);
      const html = urlBehavior[u] || metaHtml;
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
        arrayBuffer: async () => new TextEncoder().encode(html).buffer,
      };
    }
    return { ok: false };
  };
}

// snippet 双候选：必须 fetch 两次，merge 含两个 URL
gets = 0;
const fetch1 = makeFetch({
  [hubUrl]: metaHtml,
  [postUrl]: articleHtml,
});
const out1 = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [hubUrl, postUrl],
    queries: [],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: fetch1,
    maxResults: 5,
    searchDepth: "basic",
  }
);
assert.ok(gets >= 2, "snippet/index must not break on first ok");
const sec1 = out1.partialSections.directSection || "";
assert.ok(sec1.includes("hub"), "merge must include hub URL");
assert.ok(sec1.includes("blog/post"), "merge must include post URL");
const urlLines1 = (sec1.match(/URL：[^\n]+/g) || []).length;
assert.ok(urlLines1 >= 2, "merged directSection should list multiple official URLs");

// conflict: merge 同时保留 old 与 new 两个 URL
gets = 0;
const oldUrl = "https://example.test/blog/old-post";
const newUrl = "https://example.test/blog/new-post";
const fetch2 = makeFetch({
  [oldUrl]: articleHtml + "<p>2019-06-01</p>",
  [newUrl]: articleHtml + "<p>2026-01-20</p>",
});
const searchPacksHook = globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => ({
  ok: true,
  results: [
    {
      title: "2026-01-15 update",
      url: newUrl,
      content: "2026-01-15",
    },
    { title: "old", url: oldUrl, content: "2019-01-01" },
  ],
});
gets = 0;
const out2 = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [oldUrl, newUrl],
    queries: ["q"],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    fetchImpl: fetch2,
    maxResults: 5,
    searchDepth: "basic",
    message: "最新发布是什么",
  }
);
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = searchPacksHook;
assert.ok(gets >= 2);
const sec2 = out2.partialSections.directSection || "";
assert.ok(/new-post/.test(sec2));
assert.ok(/old-post/.test(sec2), "conflict merge must retain both URLs");
const urlLines2 = (sec2.match(/URL：[^\n]+/g) || []).length;
assert.ok(urlLines2 >= 2);



// authoritative: deep substantive must not stop before root substantive
const rootUrl = "https://example.test/";
const deepId = "https://example.test/blog?id=77";
gets = 0;
const fetchAuth = makeFetch({
  [rootUrl]: metaHtml,
  [deepId]: articleHtml,
});
await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: [deepId, rootUrl],
    queries: [],
  },
  {
    budget: new WebsearchBudget(60000),
    notes: [],
    uiLang: "zh",
    message: "Which SeriesX flagship model is current?",
    fetchImpl: fetchAuth,
    maxResults: 5,
    searchDepth: "basic",
  }
);
assert.ok(gets >= 2, "auth gate: must read root after deep substantive");

console.log("test_official_direct_loop.mjs OK");