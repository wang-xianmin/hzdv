import assert from "node:assert/strict";
import { discoverOfficialDomain, WebsearchBudget } from "../../agent/functions/lib/official-web-run.js";

function dohOk() {
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 1, data: "93.184.216.34" }],
    }),
  };
}

async function runDiscover(fetchImpl) {
  return discoverOfficialDomain(
    {},
    "Ling",
    new WebsearchBudget(60000),
    { fetchImpl }
  );
}

const fetch404 = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (init && init.redirect === "manual") {
    return { ok: false, status: 404, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
  }
  return { ok: false };
};
const r404 = await runDiscover(fetch404);
assert.ok(!r404.ok || r404.via !== "brand_seed" || r404.domain !== "inclusionai.com");

const shellHtml = "<html><body><motion.div/></body></html>";
const fetchShell = async (url, init) => {
  if (String(url).includes("dns-query")) return dohOk();
  if (init && init.redirect === "manual") {
    const u = String(url);
    if (u.includes("inclusionai.com/")) {
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k === "content-type" ? "text/html" : null) },
        arrayBuffer: async () => new TextEncoder().encode(shellHtml).buffer,
      };
    }
  }
  return { ok: false };
};
// rev5: a js_shell root on a registry brand-seed domain locks the domain
// (seed dom pre-matched); direct reads then skip the shell root. See
// test_brand_seed_lock_js_shell.mjs.
const rShell = await runDiscover(fetchShell);
assert.ok(rShell.ok && rShell.domain === "inclusionai.com" && rShell.via === "brand_seed" && rShell.rootJsShell === true);

console.log("test_official_discover_parking_reject.mjs OK");
