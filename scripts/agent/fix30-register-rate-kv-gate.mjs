import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  checkRegisterRateLimits,
  consumeRegisterRateSlot,
  registerRateKvKey,
  rateLimitedJsonResponse,
  registerClientIp,
  registerRateOff,
  registerRateConfig,
} from "../../functions/lib/register-rate.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");

class FakeKV {
  constructor(store) {
    this.store = store || new Map();
  }
  async get(key) {
    return this.store.has(key) ? this.store.get(key) : null;
  }
  async put(key, value, options) {
    this.store.set(key, value);
    this.lastTtl = options && options.expirationTtl;
  }
}

const sharedStore = new Map();
const env = {
  HMAC_SECRET: "fix30-gate-test-secret",
  my_kv: new FakeKV(sharedStore),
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
const bodyBase = { value: val, metadata: meta };

const rrSrc = readFileSync(
  join(repoRoot, "functions/lib/register-rate.js"),
  "utf8"
);
if (/passkey-rate/.test(rrSrc)) {
  throw new Error("register-rate must not use passkey-rate");
}
if (!/rgrl:/.test(rrSrc) || !/consumeRegisterRateSlot/.test(rrSrc)) {
  throw new Error("missing KV shared counter");
}

const resp = rateLimitedJsonResponse(600000);
if (resp.status !== 429 || JSON.parse(await resp.text()).code !== "RATE_LIMITED") {
  throw new Error("429 body");
}

const ip = "198.51.100.88";
const req = mockRequest(ip);

// 跨「isolate」：两个独立 FakeKV 句柄共用一个 store（模拟全局 KV）
const envB = {
  HMAC_SECRET: env.HMAC_SECRET,
  my_kv: new FakeKV(sharedStore),
  REGISTER_RATE_IP_LIMIT: "10",
};

for (let i = 0; i < 5; i++) {
  const r = await checkRegisterRateLimits(
    env,
    req,
    `phone:1391000000${i}`,
    bodyBase
  );
  if (!r.ok) throw new Error("isolate A block early " + i);
}
for (let i = 0; i < 5; i++) {
  const r = await checkRegisterRateLimits(
    envB,
    req,
    `phone:1392000000${i}`,
    bodyBase
  );
  if (!r.ok) throw new Error("isolate B block early " + i);
}

const r11 = await checkRegisterRateLimits(
  envB,
  req,
  "phone:13999998888",
  bodyBase
);
if (r11.ok || r11.kind !== "ip") {
  throw new Error("11th interleaved same IP should be ip limited");
}

const now = Date.now();
const winIdx = Math.floor(now / 600000);
const ipKey = registerRateKvKey("ip", ip, winIdx);
if (!sharedStore.has(ipKey) || Number(sharedStore.get(ipKey)) !== 10) {
  throw new Error(
    "KV count expected 10 got " + sharedStore.get(ipKey) + " key=" + ipKey
  );
}

const req2 = mockRequest("203.0.113.44");
const samePhone = "phone:13700137001";
for (let i = 0; i < 3; i++) {
  const r = await checkRegisterRateLimits(env, req2, samePhone, bodyBase);
  if (!r.ok) throw new Error("phone early " + i);
}
const r4 = await checkRegisterRateLimits(env, req2, samePhone, bodyBase);
if (r4.ok || r4.kind !== "phone") {
  throw new Error("4th same phone limited");
}

const failOpenEnv = { HMAC_SECRET: env.HMAC_SECRET };
const fo = await consumeRegisterRateSlot(failOpenEnv, "ip", "1.2.3.4", 1, 60000);
if (!fo) throw new Error("kv missing should fail-open");

const src = readFileSync(join(repoRoot, "functions/api/register-kv.js"), "utf8");
if (src.indexOf("checkRegisterRateLimits") > src.indexOf("verifyTurnstileWithEnv")) {
  throw new Error("rate limit must be before Turnstile");
}

if (registerRateOff({})) {
  throw new Error("REGISTER_RATE_OFF unset should enable limits");
}
if (!registerRateOff({ REGISTER_RATE_OFF: "1" })) {
  throw new Error("REGISTER_RATE_OFF=1 should disable");
}
if (registerClientIp(mockRequest("9.9.9.9")) !== "9.9.9.9") {
  throw new Error("registerClientIp");
}
if (registerRateConfig({}).ipLimit !== 30) {
  throw new Error("default ipLimit should be 30");
}
if (registerRateConfig({}).inviteLimit !== 30) {
  throw new Error("default inviteLimit should follow ip (30)");
}
if (registerRateConfig({ REGISTER_RATE_IP_LIMIT: "15" }).ipLimit !== 15) {
  throw new Error("env override REGISTER_RATE_IP_LIMIT");
}
if (registerRateConfig({ REGISTER_RATE_IP_LIMIT: "15" }).inviteLimit !== 15) {
  throw new Error("invite should follow ip when INVITE_LIMIT unset");
}

console.log("fix30-register-rate-kv-gate: ok (11th same IP 429, shared KV store)");