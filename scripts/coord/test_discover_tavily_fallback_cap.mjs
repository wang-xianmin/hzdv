import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { domainBrandTokens } from "../../agent/functions/lib/official-web-discover.js";
import { WebsearchBudget, discoverOfficialDomain } from "../../agent/functions/lib/official-web-run.js";

// Registry seed domain resolved dynamically for the fixture.
const dom = "zhipuai.cn";
const ent = domainBrandTokens(dom)[0];

// Source must carry the exhausted check inside the discover Tavily loop.
const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runSrc = fs.readFileSync(path.join(rootDir, "agent/functions/lib/official-web-run.js"), "utf8");
const discIdx = runSrc.indexOf("export async function discoverOfficialDomain");
assert.ok(discIdx >= 0);
const discBody = runSrc.slice(discIdx, discIdx + 3000);
assert.ok(
  discBody.includes("if (entitySubrequestBudgetExhausted(opts)) break;"),
  "discover Tavily fallback loop checks the entity cap"
);

let dnsCalls = 0;
const fetchImpl = async (url) => {
  const u = String(url || "");
  if (u.includes("dns-query")) {
    dnsCalls += 1;
    return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => new TextEncoder().encode("<html><body>hi</body></html>").buffer,
  };
};

// entitiesLeft=1 => cap 42. Start AT the cap: seed loop breaks before any
// validate, and the Tavily fallback loop must stop before spending search
// budget (each query would bump the counter before calling Tavily).
const opts = { fetchImpl, subrequestCount: 42, entitiesLeft: 1 };
const disc = await discoverOfficialDomain({}, ent, new WebsearchBudget(28000), opts);
assert.equal(disc.ok, false);
assert.equal(opts.subrequestCount, 42, "no seed DoH or fallback Tavily spend at cap");
assert.equal(dnsCalls, 0, "seed loop stopped before probing");

console.log("test_discover_tavily_fallback_cap.mjs OK");
