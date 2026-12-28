import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registrableDomain,
  hostAllowedForOfficialRedirect,
  hostMatchesOfficialDomain,
  isPrivateIpv4,
  isPrivateIpv6,
  normalizeOfficialDomain,
  parseHttpUrl,
  resolveHostViaDoh,
  validatePublicHostname,
} from "../../agent/functions/lib/official-web-guard.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

assert.equal(hostMatchesOfficialDomain("docs.openai.com", "openai.com"), true);
assert.equal(hostMatchesOfficialDomain("evil-openai.com", "openai.com"), false);
assert.equal(parseHttpUrl("http://openai.com/x", "openai.com"), null);
assert.equal(parseHttpUrl("https://user:pass@openai.com/x", "openai.com"), null);
assert.equal(parseHttpUrl("https://openai.com:8443/x", "openai.com"), null);
assert.equal(parseHttpUrl("https://evil.com/x", "openai.com"), null);
assert.ok(parseHttpUrl("https://docs.openai.com/pricing", "openai.com"));

assert.equal(isPrivateIpv4("10.0.0.1"), true);
assert.equal(isPrivateIpv6("::1"), true);
assert.equal(isPrivateIpv6("::ffff:7f00:1"), true);

assert.equal(normalizeOfficialDomain("127.0.0.1"), "");
assert.equal(normalizeOfficialDomain("localhost"), "");
assert.equal(normalizeOfficialDomain("foo.local"), "");
assert.equal(normalizeOfficialDomain("169.254.169.254"), "");
assert.equal(normalizeOfficialDomain("[::1]"), "");

const meta = await validatePublicHostname("metadata.google.internal", {
  fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
});
assert.equal(meta.ok, false);

const mockAOnly = async (url) => {
  const u = String(url);
  if (u.includes("type=28")) {
    return { ok: true, json: async () => ({ Status: 0, Answer: [] }) };
  }
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 1, data: "93.184.216.34" }],
    }),
  };
};
assert.equal((await resolveHostViaDoh("a-only.example", { fetchImpl: mockAOnly, timeoutMs: 3000 })).ok, true);

const mockAaaaOnly = async (url) => {
  const u = String(url);
  if (u.includes("type=1")) {
    return { ok: true, json: async () => ({ Status: 0, Answer: [] }) };
  }
  return {
    ok: true,
    json: async () => ({
      Status: 0,
      Answer: [{ type: 28, data: "2606:2800:220:1:248:1893:25c8:1946" }],
    }),
  };
};
assert.equal((await resolveHostViaDoh("aaaa-only.example", { fetchImpl: mockAaaaOnly })).ok, true);

const mockBothEmpty = async () => ({
  ok: true,
  json: async () => ({ Status: 0, Answer: [] }),
});
assert.equal((await resolveHostViaDoh("empty.example", { fetchImpl: mockBothEmpty })).error, "doh_empty");

const aPubAaaaPriv = await resolveHostViaDoh("mix.test", {
  fetchImpl: async (url) => {
    if (String(url).includes("type=28"))
      return {
        ok: true,
        json: async () => ({ Status: 0, Answer: [{ type: 28, data: "::1" }] }),
      };
    return {
      ok: true,
      json: async () => ({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }),
    };
  },
});
assert.equal(aPubAaaaPriv.ok, false);

const cnamePrivA = await resolveHostViaDoh("cname.test", {
  fetchImpl: async (url) => {
    if (String(url).includes("type=28"))
      return { ok: true, json: async () => ({ Status: 0, Answer: [] }) };
    return {
      ok: true,
      json: async () => ({
        Status: 0,
        Answer: [
          { type: 5, data: "evil.example.com" },
          { type: 1, data: "10.0.0.5" },
        ],
      }),
    };
  },
});
assert.equal(cnamePrivA.ok, false);
assert.equal(cnamePrivA.error, "private_dns");

const doh500 = await resolveHostViaDoh("fail.example", {
  fetchImpl: async () => ({ ok: false, status: 500 }),
});
assert.equal(doh500.ok, false);

const aPubAaaaServfail = await resolveHostViaDoh("servfail.test", {
  fetchImpl: async (url) => {
    if (String(url).includes("type=28")) {
      return { ok: true, json: async () => ({ Status: 2, Answer: [] }) };
    }
    return {
      ok: true,
      json: async () => ({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }),
    };
  },
});
assert.equal(aPubAaaaServfail.ok, false);
assert.equal(aPubAaaaServfail.error, "doh_status_2");

const missingStatus = await resolveHostViaDoh("nostatus.test", {
  fetchImpl: async () => ({
    ok: true,
    json: async () => ({ Answer: [{ type: 1, data: "8.8.8.8" }] }),
  }),
});
assert.equal(missingStatus.ok, false);
assert.equal(missingStatus.error, "doh_bad_status");

for (const badAaaa of [null, "", false, "0"]) {
  const label = String(badAaaa);
  const r = await resolveHostViaDoh("bad-aaaa-" + label + ".test", {
    fetchImpl: async (url) => {
      if (String(url).includes("type=28")) {
        return { ok: true, json: async () => ({ Status: badAaaa, Answer: [] }) };
      }
      return {
        ok: true,
        json: async () => ({ Status: 0, Answer: [{ type: 1, data: "8.8.8.8" }] }),
      };
    },
  });
  assert.equal(r.ok, false, "AAAA Status " + label);
  assert.equal(r.error, "doh_bad_status", "AAAA Status " + label);
}

const runSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/official-web-run.js"),
  "utf8"
);
assert.ok(!runSrc.includes("plannerEnabled"));

assert.equal(registrableDomain("help.aliyun.com"), "aliyun.com");
assert.equal(registrableDomain("dashscope.aliyun.com"), "aliyun.com");
assert.equal(
  hostAllowedForOfficialRedirect("help.aliyun.com", "dashscope.aliyun.com"),
  true
);
assert.equal(hostAllowedForOfficialRedirect("evil.com", "dashscope.aliyun.com"), false);

console.log("test_official_web_guard.mjs OK");