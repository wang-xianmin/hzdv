import assert from "node:assert/strict";
import {
  fetchOfficialPage,
  isJsShellText,
  stripHtmlToText,
} from "../../agent/functions/lib/official-web-fetch.js";
import { assembleWebCtxHardCap, WEB_CTX_HARD_CAP } from "../../agent/functions/lib/official-web-ctx.js";

assert.equal(isJsShellText("short"), true);
assert.ok(!isJsShellText("x".repeat(200)));

const html = "<html><title>T</title><body><p>" + "hello ".repeat(40) + "</p></body></html>";
const text = stripHtmlToText(html);
assert.ok(text.includes("hello"));

let fetches = 0;
const mockFetch = async (url, init) => {
  fetches += 1;
  if (String(url).includes("dns-query")) {
    const u = String(url);
    return {
      ok: true,
      json: async () => ({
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
  if (init && init.redirect === "manual") {
    return {
      ok: true,
      status: 200,
      headers: { get: () => "text/html" },
      arrayBuffer: async () => new TextEncoder().encode(html).buffer,
    };
  }
  return { ok: false };
};

const res = await fetchOfficialPage(
  "https://docs.example.com/page",
  "example.com",
  { fetchImpl: mockFetch, timeoutMs: 5000 }
);
assert.equal(res.ok, true);
assert.ok(fetches >= 1);

const cap = assembleWebCtxHardCap(["【官网直查】" + "a".repeat(4000), "tail"], WEB_CTX_HARD_CAP);
assert.ok(cap.length <= WEB_CTX_HARD_CAP);
assert.ok(cap.startsWith("【官网直查】"));

console.log("test_official_web_fetch.mjs OK");