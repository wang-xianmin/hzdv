import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import {
  checkRegisterRateLimits,
  registerRateConfig,
} from "../../functions/lib/register-rate.js";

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

function mockRequest(ip) {
  return {
    headers: {
      get(name) {
        if (String(name).toLowerCase() === "cf-connecting-ip") return ip;
        return null;
      },
    },
  };
}

const cfg0 = registerRateConfig({});
if (cfg0.inviteLimit !== 30 || cfg0.inviteWindowMs !== 600000) {
  throw new Error("default invite should follow ip 30/600000");
}
const cfgIp = registerRateConfig({ REGISTER_RATE_IP_LIMIT: "12" });
if (cfgIp.inviteLimit !== 12) {
  throw new Error("invite should follow REGISTER_RATE_IP_LIMIT");
}
const cfgOv = registerRateConfig({
  REGISTER_RATE_IP_LIMIT: "30",
  REGISTER_RATE_INVITE_LIMIT: "5",
});
if (cfgOv.inviteLimit !== 5) {
  throw new Error("REGISTER_RATE_INVITE_LIMIT override");
}

const env = {
  HMAC_SECRET: "fix32-gate-secret",
  my_kv: new FakeKV(),
  REGISTER_RATE_IP_LIMIT: "100",
  REGISTER_RATE_INVITE_LIMIT: "5",
};
const req = mockRequest("203.0.113.99");
const val = { group: "g1" };
const meta = { type: "0" };

for (let i = 0; i < 5; i++) {
  const body = {
    value: val,
    metadata: meta,
    inviteCode: String(100000 + i),
  };
  const r = await checkRegisterRateLimits(
    env,
    req,
    `phone:1388000000${i}`,
    body
  );
  if (!r.ok) {
    throw new Error("unexpected block at invite try " + (i + 1) + " " + r.kind);
  }
}

const body6 = {
  value: val,
  metadata: meta,
  inviteCode: "999999",
};
const r6 = await checkRegisterRateLimits(env, req, "phone:13880000099", body6);
if (r6.ok || r6.kind !== "invite") {
  throw new Error("6th invite attempt should be invite limited");
}

console.log("fix32-register-rate-invite-gate: ok");