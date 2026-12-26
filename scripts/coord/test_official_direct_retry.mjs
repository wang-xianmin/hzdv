import assert from "node:assert/strict";
import {
  WebsearchBudget,
  runOfficialWebPath,
  listOfficialFetchCandidates,
  OFFICIAL_MIN_STEP_MS,
} from "../../agent/functions/lib/official-web-run.js";

assert.deepEqual(
  listOfficialFetchCandidates(
    ["https://docs.example.com/a", "https://example.com/pricing"],
    [],
    "example.com",
    2
  ).length,
  2
);
const cand = listOfficialFetchCandidates(
  ["https://docs.example.com/a", "https://example.com/pricing"],
  [{ url: "https://docs.example.com/b" }],
  "example.com",
  2
);
assert.ok(cand.length <= 2);
assert.equal(cand[0], "https://docs.example.com/a");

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
const html = "<html><title>T</title><body><p>" + "pricing ".repeat(80) + "</p></body></html>";
const fetchImpl = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk(url);
  if (init && init.redirect === "manual") {
    pageGets += 1;
    if (pageGets === 1) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
        arrayBuffer: async () =>
          new TextEncoder().encode("Please Enable JavaScript to view this page").buffer,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
      arrayBuffer: async () => new TextEncoder().encode(html).buffer,
    };
  }
  return { ok: false };
};

const budget = new WebsearchBudget(60000);
const notes = [];
pageGets = 0;
const out = await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.com",
    entity: "Example",
    official_urls: ["https://docs.example.com/fail", "https://example.com/ok"],
    queries: [],
  },
  { budget, notes, uiLang: "zh", fetchImpl, maxResults: 5, searchDepth: "basic" }
);
assert.equal(out.ok, true);
assert.ok(pageGets >= 2, "should retry second URL after js_shell fail");
assert.ok(notes.some((n) => /重试|retry/i.test(n)));
assert.ok(out.partialSections.directSection.includes("官网域：example.com"));
assert.ok(/【官网直查】/.test(out.partialSections.directSection));

const tight = new WebsearchBudget(2000);
const notes2 = [];
pageGets = 0;
tight.deadline = Date.now() + OFFICIAL_MIN_STEP_MS + 500;
await runOfficialWebPath(
  {},
  {
    strategy: "official",
    official_domain: "example.com",
    official_urls: ["https://docs.example.com/fail", "https://example.com/ok"],
    queries: [],
  },
  { budget: tight, notes: notes2, uiLang: "zh", fetchImpl, maxResults: 5, searchDepth: "basic" }
);
assert.ok(pageGets <= 1, "budget too tight for retry");

console.log("test_official_direct_retry.mjs OK");