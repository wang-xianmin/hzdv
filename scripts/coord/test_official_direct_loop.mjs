import assert from "node:assert/strict";
import {
  WebsearchBudget,
  runOfficialWebPath,
  OFFICIAL_MIN_STEP_MS,
} from "../../agent/functions/lib/official-web-run.js";

function dohOk(url) {
  const u = String(url);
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

// snippet 双候选：必须 fetch 两次
gets = 0;
const fetch1 = makeFetch({
  "https://example.test/hub": metaHtml,
  "https://example.test/blog/post": articleHtml,
});
const budget1 = new WebsearchBudget(60000);
const notes1 = [];
const out1 = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: ["https://example.test/hub", "https://example.test/blog/post"],
    queries: [],
  },
  { budget: budget1, notes: notes1, uiLang: "zh", fetchImpl: fetch1, maxResults: 5, searchDepth: "basic" }
);
assert.ok(gets >= 2, "snippet/index must not break on first ok");
assert.equal(out1.direct.url, "https://example.test/blog/post");

// conflict: search has newer date, first substantive old
gets = 0;
const fetch2 = makeFetch({
  "https://example.test/blog/old-post": articleHtml + "<p>2019-06-01</p>",
  "https://example.test/blog/new-post": articleHtml + "<p>2026-01-20</p>",
});
const searchPacksHook = globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = async () => ({
  ok: true,
  results: [
    {
      title: "2026-01-15 update",
      url: "https://example.test/blog/new-post",
      content: "2026-01-15",
    },
    { title: "old", url: "https://example.test/blog/old-post", content: "2019-01-01" },
  ],
});
const budget2 = new WebsearchBudget(60000);
const notes2 = [];
gets = 0;
const out2 = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.test",
    official_urls: ["https://example.test/blog/old-post", "https://example.test/blog/new-post"],
    queries: ["q"],
  },
  {
    budget: budget2,
    notes: notes2,
    uiLang: "zh",
    fetchImpl: fetch2,
    maxResults: 5,
    searchDepth: "basic",
    message: "最新发布是什么",
  }
);
globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY = searchPacksHook;
assert.ok(gets >= 2);
assert.ok(/new-post/.test(out2.partialSections.directSection || ""));

console.log("test_official_direct_loop.mjs OK");