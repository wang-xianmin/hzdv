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
assert.equal(parseHttpUrl("https://openai.com:8443/x", "openai.com"), null);
assert.ok(parseHttpUrl("https://docs.openai.com/pricing", "openai.com"));

assert.equal(isPrivateIpv4("10.0.0.1"), true);
assert.equal(isPrivateIpv4("8.8.8.8"), false);
assert.equal(isPrivateIpv6("::1"), true);

const calls = [];
const mockFetch = async (url) => {
  calls.push(url);
  if (String(url).includes("type=1")) {
    return {
      ok: true,
      json: async () => ({
        Answer: [{ type: 1, data: "93.184.216.34" }],
      }),
    };
  }
  return {
    ok: true,
    json: async () => ({ Answer: [{ type: 28, data: "2606:2800:220:1:248:1893:25c8:1946" }] }),
  };
};
const ok = await resolveHostViaDoh("example.com", { fetchImpl: mockFetch, timeoutMs: 2000 });
assert.equal(ok.ok, true);

const priv = await resolveHostViaDoh("x.test", {
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({ Answer: [{ type: 1, data: "127.0.0.1" }] }),
  }),
});
assert.equal(priv.ok, false);

assert.equal(normalizeOfficialDomain("https://OpenAI.com/foo"), "openai.com");

console.log("test_official_web_guard.mjs OK");