import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  checkRegisterRateLimits,
  rateLimitedJsonResponse,
  registerClientIp,
  registerRateOff,
} from "../../functions/lib/register-rate.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");

class FakeKV {
  constructor() {
    this.store = new Map();
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  async put(key, value, options) {
    this.store.set(key, value);
  }
}
const env = {
  HMAC_SECRET: "fix29-gate-test-secret",
  my_kv: new FakeKV(),
  REGISTER_RATE_IP_LIMIT: "10",
};

function mockRequest(ip) {
  return {
    headers: {
      get(name) {
        const n = String(name || "").toLowerCase();
        if (n === "cf-connecting-ip") return ip;
        return null;
      },
    },
  };
}

const val = { group: "g1" };
const meta = { type: "0" };

if (registerRateOff({})) {
  throw new Error("REGISTER_RATE_OFF unset should not disable limits");
}
if (!registerRateOff({ REGISTER_RATE_OFF: "1" })) {
  throw new Error("REGISTER_RATE_OFF=1 should disable limits");
}
if (registerClientIp(mockRequest("203.0.113.9")) !== "203.0.113.9") {
  throw new Error("registerClientIp cf");
}
const xffReq = {
  headers: {
    get(name) {
      if (name === "X-Forwarded-For") return " 1.1.1.1 , 2.2.2.2";
      return null;
    },
  },
};
if (registerClientIp(xffReq) !== "1.1.1.1") {
  throw new Error("registerClientIp xff first");
}

const resp = rateLimitedJsonResponse(600000);
if (resp.status !== 429) throw new Error("status");
const body = JSON.parse(await resp.text());
if (body.code !== "RATE_LIMITED") throw new Error("code");
if (resp.headers.get("Retry-After") !== "600") throw new Error("retry-after");

const ip = "198.51.100.50";
const req = mockRequest(ip);
const bodyBase = { key: "phone:13900000000", value: val, metadata: meta };

for (let i = 0; i < 10; i++) {
  const key = `phone:1390000000${String(i).padStart(2, "0")}`;
  const r = await checkRegisterRateLimits(env, req, key, bodyBase);
  if (!r.ok) {
    throw new Error("unexpected ip block at " + (i + 1) + " kind=" + r.kind);
  }
}
const r11 = await checkRegisterRateLimits(
  env,
  req,
  "phone:13900000099",
  bodyBase
);
if (r11.ok || r11.kind !== "ip") {
  throw new Error("11th same IP should be ip limited");
}

const req2 = mockRequest("203.0.113.77");
const samePhone = "phone:13700137000";
for (let i = 0; i < 3; i++) {
  const r = await checkRegisterRateLimits(env, req2, samePhone, bodyBase);
  if (!r.ok) {
    throw new Error("unexpected phone block at " + (i + 1));
  }
}
const r4 = await checkRegisterRateLimits(env, req2, samePhone, bodyBase);
if (r4.ok || r4.kind !== "phone") {
  throw new Error("4th same phone should be phone limited");
}

const src = readFileSync(join(repoRoot, "functions/api/register-kv.js"), "utf8");
if (!/checkRegisterRateLimits/.test(src)) {
  throw new Error("register-kv missing rate limit hook");
}
const rlIdx = src.indexOf("checkRegisterRateLimits");
const tsIdx = src.indexOf("verifyTurnstileWithEnv");
if (rlIdx < 0 || tsIdx < 0 || rlIdx > tsIdx) {
  throw new Error("rate limit must run before Turnstile");
}

console.log("fix29-register-rate-gate: ok");