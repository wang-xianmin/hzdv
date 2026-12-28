import assert from "node:assert/strict";
import {
  hostAllowedForOfficialRedirect,
  registrableDomain,
} from "../../agent/functions/lib/official-web-guard.js";
import {
  fetchOfficialPage,
  isJsShellText,
  stripHtmlToText,
  trimIncompleteHtml,
  MAX_BYTES,
  selectRelevantExcerpt,
} from "../../agent/functions/lib/official-web-fetch.js";
import {
  assembleWebCtxHardCap,
  buildOfficialWebPack,
  clampWebCtx,
  formatOfficialSearchSection,
  WEB_CTX_HARD_CAP,
  canonicalOfficialSearchKey,
} from "../../agent/functions/lib/official-web-ctx.js";
import { buildWebCtxFromParts } from "../../agent/functions/lib/official-web-run.js";

assert.equal(isJsShellText("short"), true);
assert.ok(!isJsShellText("x".repeat(200)));
assert.equal(isJsShellText("Please Enable JavaScript to view this page"), true);

const html = "<html><title>T</title><body><p>" + "hello ".repeat(40) + "</p></body></html>";
const text = stripHtmlToText(html);
assert.ok(text.includes("hello"));

const fullHtml = "<html><body><p>keep</p><script>ok();</script></body></html>";
assert.equal(trimIncompleteHtml(fullHtml), fullHtml);
const openScript = "<html><p>Particle-1 pricing visible</p><script>var junk=1;";
const trimmed = trimIncompleteHtml(openScript);
assert.ok(trimmed.includes("Particle-1"));
assert.ok(!/<script/i.test(trimmed));
const openStyle = "<html><p>x</p><style>.a{color:red";
assert.ok(!/<style/i.test(trimIncompleteHtml(openStyle)));

function dohOk(url) {
  const u = String(url);
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [
        {
          type: u.includes("type=28") ? 28 : 1,
          data: u.includes("type=28")
            ? "2606:2800:220:1:248:1893:25c8:1946"
            : "93.184.216.34",
        },
      ],
    }),
  };
}

let pageGets = 0;
const mockFetchOk = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    pageGets += 1;
    assert.equal(init.redirect, "manual");
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => new TextEncoder().encode(html).buffer,
    };
  }
  return { ok: false };
};

pageGets = 0;
const res = await fetchOfficialPage("https://docs.example.com/page", "example.com", {
  fetchImpl: mockFetchOk,
  timeoutMs: 5000,
});
assert.equal(res.ok, true);
assert.equal(pageGets, 1);

const redirectFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 302,
      headers: { get: () => "https://evil.com/steal" },
    };
  }
  return { ok: false };
};
assert.equal(
  (await fetchOfficialPage("https://docs.example.com/a", "example.com", { fetchImpl: redirectFetch }))
    .error,
  "redirect_host"
);

const redirectHttp = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 302,
      headers: { get: () => "http://example.com/x" },
    };
  }
  return { ok: false };
};
assert.equal(
  (await fetchOfficialPage("https://docs.example.com/a", "example.com", { fetchImpl: redirectHttp }))
    .error,
  "redirect_host"
);

let hops = 0;
const redirectLimit = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    hops += 1;
    return {
      ok: true,
      status: 302,
      headers: { get: () => "https://docs.example.com/hop" + hops },
    };
  }
  return { ok: false };
};
assert.equal(
  (await fetchOfficialPage("https://docs.example.com/start", "example.com", {
    fetchImpl: redirectLimit,
    maxRedirects: 2,
  })).error,
  "redirect_limit"
);

const redirectPrivDoh = async (url, init) => {
  const u = String(url);
  if (u.includes("dns-query") && u.includes("hop.")) {
    return {
      ok: true,
      json: async () => ({ Status: 0, Answer: [{ type: 1, data: "127.0.0.1" }] }),
    };
  }
  if (u.includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 302,
      headers: { get: () => "https://hop.example.com/x" },
    };
  }
  return { ok: false };
};
assert.equal(
  (
    await fetchOfficialPage("https://docs.example.com/a", "example.com", {
      fetchImpl: redirectPrivDoh,
    })
  ).error,
  "redirect_doh"
);

const pngFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: () => "image/png" },
      arrayBuffer: async () => new Uint8Array(10).buffer,
    };
  }
  return { ok: false };
};
assert.equal(
  (await fetchOfficialPage("https://docs.example.com/i", "example.com", { fetchImpl: pngFetch }))
    .error,
  "content_type"
);

const largeCl = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: {
        get: (k) =>
          k === "content-type" ? "text/html" : k === "content-length" ? String(400 * 1024) : null,
      },
      arrayBuffer: async () =>
        new TextEncoder()
          .encode("<html><body><p>" + "openrouter pricing ".repeat(12) + "</p></body></html>")
          .buffer,
    };
  }
  return { ok: false };
};
const bigRes = await fetchOfficialPage("https://docs.example.com/big", "example.com", {
  fetchImpl: largeCl,
});
assert.equal(bigRes.ok, true);

const marker = "Particle-1 pricing free tier visible " + "detail ".repeat(12);
const headBytes = new TextEncoder().encode(
  "<!DOCTYPE html><html><body><p>" + marker + "</p>"
);
const tailBytes = new TextEncoder().encode("<script>" + "Z".repeat(400 * 1024));
const hugeBuf = new Uint8Array(headBytes.length + tailBytes.length);
hugeBuf.set(headBytes, 0);
hugeBuf.set(tailBytes, headBytes.length);
const STREAM_CHUNK = 40 * 1024;
let streamChunks = 0;
let streamBytes = 0;
let streamCancelled = false;
let streamCancelCount = 0;
let streamReadAfterCancel = false;
const streamFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
      body: {
        getReader() {
          let off = 0;
          return {
            async read() {
              if (streamCancelled) {
                streamReadAfterCancel = true;
                return { done: true, value: undefined };
              }
              if (off >= hugeBuf.length) return { done: true, value: undefined };
              const end = Math.min(off + STREAM_CHUNK, hugeBuf.length);
              const value = hugeBuf.slice(off, end);
              off = end;
              streamChunks += 1;
              streamBytes = off;
              return { done: false, value };
            },
            async cancel() {
              streamCancelCount += 1;
              streamCancelled = true;
            },
          };
        },
      },
    };
  }
  return { ok: false };
};
const streamRes = await fetchOfficialPage("https://docs.example.com/huge", "example.com", {
  fetchImpl: streamFetch,
});
assert.equal(streamRes.ok, true);
assert.ok(/Particle-1/.test(streamRes.text));
assert.equal(streamRes.truncated, true);
assert.equal(streamCancelled, true);
assert.equal(streamCancelCount, 1);
assert.equal(streamReadAfterCancel, false);
assert.ok(streamBytes <= MAX_BYTES + STREAM_CHUNK);
assert.ok(streamBytes < hugeBuf.length);
assert.ok(!/ZZZZZZ/.test(streamRes.text));

const jsonSmall = JSON.stringify({
  data: [
    {
      id: "particle-1",
      name: "Particle 1",
      pricing: { free: true, context: "1M tokens", details: "x".repeat(120) },
    },
  ],
});
const smallJsonFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "application/json" : null) },
      arrayBuffer: async () => new TextEncoder().encode(jsonSmall).buffer,
    };
  }
  return { ok: false };
};
const smallJsonRes = await fetchOfficialPage(
  "https://api.example.com/v1/models",
  "example.com",
  { fetchImpl: smallJsonFetch }
);
assert.equal(smallJsonRes.ok, true);
assert.ok(smallJsonRes.text.includes("particle-1"));

const jsonTruncBody = new TextEncoder().encode(
  '{"data":[{"id":"model-a"},' + '"pad":"' + "y".repeat(400 * 1024)
);
let jsonCancelled = false;
let jsonCancelCount = 0;
let jsonStreamBytes = 0;
const jsonTruncFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "application/json" : null) },
      body: {
        getReader() {
          let off = 0;
          return {
            async read() {
              if (jsonCancelled) return { done: true, value: undefined };
              if (off >= jsonTruncBody.length) return { done: true, value: undefined };
              const end = Math.min(off + 48 * 1024, jsonTruncBody.length);
              const value = jsonTruncBody.slice(off, end);
              off = end;
              jsonStreamBytes = off;
              return { done: false, value };
            },
            async cancel() {
              jsonCancelCount += 1;
              jsonCancelled = true;
            },
          };
        },
      },
    };
  }
  return { ok: false };
};
const jsonTruncRes = await fetchOfficialPage(
  "https://api.example.com/v1/models",
  "example.com",
  { fetchImpl: jsonTruncFetch }
);
assert.equal(jsonTruncRes.ok, false);
assert.equal(jsonTruncRes.error, "json_truncated");
assert.equal(jsonCancelCount, 1);
assert.ok(jsonStreamBytes <= MAX_BYTES + 48 * 1024);

const shellFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: () => "text/html" },
      arrayBuffer: async () =>
        new TextEncoder().encode("<html>Enable JavaScript</html>").buffer,
    };
  }
  return { ok: false };
};
assert.equal(
  (await fetchOfficialPage("https://docs.example.com/js", "example.com", { fetchImpl: shellFetch }))
    .error,
  "js_shell"
);

const hangFetch = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    return new Promise((resolve, reject) => {
      const sig = init && init.signal;
      if (sig && sig.aborted) {
        const e = new Error("aborted");
        e.name = "AbortError";
        reject(e);
        return;
      }
      if (sig) {
        sig.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          reject(e);
        });
      }
    });
  }
  return { ok: false };
};
const t0 = Date.now();
const tout = await fetchOfficialPage("https://docs.example.com/hang", "example.com", {
  fetchImpl: hangFetch,
  deadlineMs: Date.now() + 300,
});
assert.ok(Date.now() - t0 < 2500);
assert.equal(tout.error, "timeout");

const cap = assembleWebCtxHardCap(["【官网直查】" + "a".repeat(4000), "tail"], WEB_CTX_HARD_CAP);
assert.ok(cap.length <= WEB_CTX_HARD_CAP);
assert.ok(cap.startsWith("【官网直查】"));
assert.ok(clampWebCtx("z".repeat(5000)).length <= WEB_CTX_HARD_CAP);

const searchPack = {
  ok: true,
  results: [
    { title: "S", url: "https://docs.example.com/s", content: "snippet" },
    { title: "S2", url: "https://docs.example.com/s2", content: "x" },
  ],
};
const direct = {
  ok: true,
  url: "https://docs.example.com/d",
  fetchedAt: 1,
  text: "direct body",
};
const merged = buildWebCtxFromParts(
  {
    directSection: "【官网直查】direct",
    searchSection: formatOfficialSearchSection([searchPack], "zh"),
  },
  null,
  "zh",
  "zh"
);
assert.ok(merged.indexOf("【官网直查】direct") < merged.indexOf("【官网搜索】"));
assert.ok(merged.length <= WEB_CTX_HARD_CAP);

const pack = buildOfficialWebPack(direct, [searchPack]);
assert.ok(pack.results.length >= 2 && pack.results.length <= 8);
assert.equal(pack.source, "official");

const many = {
  ok: true,
  results: Array.from({ length: 12 }, (_, i) => ({
    title: "t" + i,
    url: "https://docs.example.com/" + i,
    content: "c",
  })),
};
const section = formatOfficialSearchSection([many], "zh");
const urlCount = (section.match(/URL:/g) || []).length;
assert.ok(urlCount <= 8);



const navNoise = "NAV_ONLY_MARKER_" + "nav ".repeat(80);
const mainReal = "REAL_MAIN_CONTENT_" + "model ".repeat(60);
const mainHtml =
  "<html><title>Test</title><body><nav>" +
  navNoise +
  "</nav><main><p>" +
  mainReal +
  "</p></main></body></html>";
const mainText = stripHtmlToText(mainHtml);
assert.ok(mainText.includes("REAL_MAIN_CONTENT"));
assert.ok(mainText.startsWith("Title: Test\n"));
assert.ok(!mainText.includes("NAV_ONLY_MARKER"));

const shortMain =
  "<html><body><nav>" +
  navNoise +
  "</nav><main>tiny</main><p>fallback filler " +
  "word ".repeat(50) +
  "</p></body></html>";
const shortMainText = stripHtmlToText(shortMain);
assert.ok(shortMainText.includes("fallback filler"));
assert.ok(shortMainText.includes("NAV_ONLY_MARKER")); // fallback 整页含 nav

const SEARCH_MARKER_BUDGET = "UNIQUE_SEARCH_MARKER_BUDGET";
const longDirect = "【官网直查】" + "D".repeat(3200);
const searchChunk = SEARCH_MARKER_BUDGET + " " + "S".repeat(500);
const budgetCtx = buildWebCtxFromParts(
  {
    directSection: longDirect,
    searchSection: "【官网搜索】\n[1] t\nURL: https://x\n" + searchChunk,
  },
  null,
  "zh",
  "zh"
);
assert.ok(budgetCtx.length <= WEB_CTX_HARD_CAP);
assert.ok(budgetCtx.indexOf("【官网直查】") < budgetCtx.indexOf(SEARCH_MARKER_BUDGET));
assert.ok(budgetCtx.includes(SEARCH_MARKER_BUDGET));
const directPart = budgetCtx.slice(0, budgetCtx.indexOf("【官网搜索】"));
assert.ok(directPart.length <= 2205);

const directOnly = buildWebCtxFromParts(
  { directSection: "【官网直查】" + "L".repeat(3400), searchSection: "" },
  null,
  "zh",
  "zh"
);
assert.ok(directOnly.length <= WEB_CTX_HARD_CAP);
assert.ok(directOnly.length > 3000);


const faqLine =
  "If you have purchased at least 10 credits, your free model rate limit will be 1000 requests per day. Otherwise, you will be rate limited to 50 free model API requests per day.";
const longNoise = ("Navigation noise only. ").repeat(400);
const longDoc = "Title: FAQ\n" + longNoise + " " + faqLine + " tail.";
const picked = selectRelevantExcerpt(
  longDoc,
  "OpenRouter 免费额度 rate limit",
  3000
);
assert.ok(picked.includes("1000 requests per day"));
assert.ok(picked.includes("50 free model API requests per day"));
assert.ok(picked.length <= 3000);
assert.equal(selectRelevantExcerpt("short", "x", 3000), "short");
assert.equal(
  selectRelevantExcerpt(longNoise + "only", "", 3000),
  (longNoise + "only").slice(0, 3000)
);

assert.equal(
  canonicalOfficialSearchKey("https://openrouter.ai/fr/collections"),
  canonicalOfficialSearchKey("https://openrouter.ai/collections")
);
assert.equal(
  canonicalOfficialSearchKey("https://openrouter.ai/collections?q=vision"),
  canonicalOfficialSearchKey("https://openrouter.ai/collections")
);

const dedupPack = {
  ok: true,
  results: [
    { title: "A", url: "https://openrouter.ai/fr/collections", content: "c1" },
    { title: "B", url: "https://openrouter.ai/collections?q=vision", content: "c2" },
    { title: "C", url: "https://openrouter.ai/ja/collections", content: "c3" },
    { title: "D", url: "https://openrouter.ai/zh-CN/collections", content: "c4" },
    { title: "E", url: "https://openrouter.ai/docs", content: "unique" },
  ],
};
const dedupSec = formatOfficialSearchSection([dedupPack], "zh");
const dedupUrlCount = (dedupSec.match(/URL:/g) || []).length;
assert.equal(dedupUrlCount, 2, "dedup got " + dedupUrlCount);
assert.ok(dedupSec.includes("https://openrouter.ai/fr/collections"));
assert.ok(dedupSec.includes("unique"));

assert.equal(registrableDomain("bailian.console.aliyun.com"), "aliyun.com");
assert.ok(
  hostAllowedForOfficialRedirect("help.aliyun.com", "dashscope.aliyun.com")
);

console.log("test_official_web_fetch.mjs OK");


assert.equal(registrableDomain("bailian.console.aliyun.com"), "aliyun.com");
assert.ok(
  hostAllowedForOfficialRedirect("help.aliyun.com", "dashscope.aliyun.com")
);


