import assert from "node:assert/strict";
import {
  hostMatchesOfficialDomain,
  isPrivateIpv4,
  isPrivateIpv6,
  normalizeOfficialDomain,
  parseHttpUrl,
  resolveHostViaDoh,
} from "../../agent/functions/lib/official-web-guard.js";

assert.equal(hostMatchesOfficialDomain("docs.openai.com", "openai.com"), true);
assert.equal(hostMatchesOfficialDomain("evil-openai.com", "openai.com"), false);
assert.equal(parseHttpUrl("http://openai.com/x", "openai.com"), null);
assert.ok(parseHttpUrl("https://docs.openai.com/pricing", "openai.com"));

assert.equal(isPrivateIpv4("10.0.0.1"), true);
assert.equal(isPrivateIpv6("::1"), true);
assert.equal(isPrivateIpv6("::ffff:7f00:1"), true);

assert.equal(normalizeOfficialDomain("127.0.0.1"), "");
assert.equal(normalizeOfficialDomain("localhost"), "");
assert.equal(normalizeOfficialDomain("foo.local"), "");

const mockFetchBothPublic = async (url) => {
  const u = String(url);
  if (u.includes("type=28")) {
    return {
      ok: true,
      json: async () => ({ Answer: [{ type: 28, data: "2606:2800:220:1:248:1893:25c8:1946" }] }),
    };
  }
  return {
    ok: true,
    json: async () => ({ Answer: [{ type: 1, data: "93.184.216.34" }] }),
  };
};
const ok = await resolveHostViaDoh("example.com", { fetchImpl: mockFetchBothPublic, timeoutMs: 3000 });
assert.equal(ok.ok, true);

const aPubAaaaPriv = await resolveHostViaDoh("mix.test", {
  fetchImpl: async (url) => {
    if (String(url).includes("type=28"))
      return { ok: true, json: async () => ({ Answer: [{ type: 28, data: "::1" }] }) };
    return { ok: true, json: async () => ({ Answer: [{ type: 1, data: "8.8.8.8" }] }) };
  },
});
assert.equal(aPubAaaaPriv.ok, false);

console.log("test_official_web_guard.mjs OK");