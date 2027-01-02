import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { brandSeedRootRejectsDomainLock } from "../../agent/functions/lib/official-web-brand-seed.js";
import { domainBrandTokens, seedDomainMatchesEntity } from "../../agent/functions/lib/official-web-discover.js";
import { WebsearchBudget, discoverOfficialDomain } from "../../agent/functions/lib/official-web-run.js";

// Registry seed domain resolved dynamically (no new business literals in lib code).
const dom = "zhipuai.cn";
const ent = domainBrandTokens(dom)[0];
assert.ok(ent, "registry token for seed domain");
assert.equal(seedDomainMatchesEntity(ent, dom), true);

// fetchOfficialPage js_shell shape: ok=false, error, url, visibleLen; NO host field.
const probe = { ok: false, error: "js_shell", url: "https://" + dom + "/", visibleLen: 0 };
assert.equal("host" in probe, false);

// seedDom path (loop dom already matched before probing)
const gate = brandSeedRootRejectsDomainLock(probe, ent, dom);
assert.equal(gate.reject, false);
assert.equal(gate.reason, "brand_seed_root_js_shell");

// probe.url fallback when seedDom omitted
assert.equal(brandSeedRootRejectsDomainLock(probe, ent).reject, false);

// mismatched seed dom must not lock
assert.equal(brandSeedRootRejectsDomainLock(probe, ent, "example.com").reject, true);

// other !ok failures still reject
assert.equal(
  brandSeedRootRejectsDomainLock({ ok: false, error: "http_500", url: "https://" + dom + "/" }, ent, dom).reject,
  true
);

// Call site must pass the loop dom (no probe.host/probeHost dependency).
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const runSrc = fs.readFileSync(path.join(root, "agent/functions/lib/official-web-run.js"), "utf8");
assert.ok(runSrc.includes("brandSeedRootRejectsDomainLock(probe, ent, dom)"), "call site passes dom");
assert.ok(!runSrc.includes("probe.host"), "no probe.host");
const seedSrc = fs.readFileSync(path.join(root, "agent/functions/lib/official-web-brand-seed.js"), "utf8");
assert.ok(!seedSrc.includes("probe.host"), "brand-seed has no probe.host");
assert.ok(!seedSrc.includes("probeHost"), "brand-seed has no probeHost");

// Integration: discover locks the seed domain even though the root probe is js_shell.
const shellHtml = "<html><head><title>app</title></head><body><script>boot()</script></body></html>";
const fetchImpl = async (url) => {
  const u = String(url || "");
  if (u.includes("dns-query")) {
    return { ok: true, json: async () => ({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }) };
  }
  return {
    ok: true,
    status: 200,
    headers: { get: () => "text/html" },
    arrayBuffer: async () => new TextEncoder().encode(shellHtml).buffer,
  };
};
const budget = new WebsearchBudget(28000);
const disc = await discoverOfficialDomain({}, ent, budget, { fetchImpl, subrequestCount: 0 });
assert.equal(disc.ok, true, "discover should lock via js_shell seed");
assert.equal(disc.domain, dom);
assert.equal(disc.rootJsShell, true);

console.log("test_brand_seed_lock_js_shell.mjs OK");
