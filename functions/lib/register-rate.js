/**
 * 注册接口多维限速（FIX29）：复用 passkey-rate.rateLimit。
 * bucket 禁止明文手机号；日志不记手机号。
 */

import { rateLimit } from "./passkey-rate.js";
import { hmacHex } from "./kv-secure.js";
import { getPhoneFromPhoneKey } from "./group-index.js";

const DEFAULTS = {
  ipLimit: 10,
  ipWindowMs: 600000,
  phoneLimit: 3,
  phoneWindowMs: 3600000,
  inviteLimit: 20,
  inviteWindowMs: 600000,
};

export function registerRateOff(env) {
  return ["1", "true", "yes"].includes(
    String((env && env.REGISTER_RATE_OFF) || "").toLowerCase()
  );
}

function envInt(env, key, fallback) {
  const n = Number(env && env[key]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function registerRateConfig(env) {
  const e = env || {};
  return {
    ipLimit: envInt(e, "REGISTER_RATE_IP_LIMIT", DEFAULTS.ipLimit),
    ipWindowMs: envInt(e, "REGISTER_RATE_IP_WINDOW_MS", DEFAULTS.ipWindowMs),
    phoneLimit: envInt(e, "REGISTER_RATE_PHONE_LIMIT", DEFAULTS.phoneLimit),
    phoneWindowMs: envInt(
      e,
      "REGISTER_RATE_PHONE_WINDOW_MS",
      DEFAULTS.phoneWindowMs
    ),
    inviteLimit: envInt(e, "REGISTER_RATE_INVITE_LIMIT", DEFAULTS.inviteLimit),
    inviteWindowMs: envInt(
      e,
      "REGISTER_RATE_INVITE_WINDOW_MS",
      DEFAULTS.inviteWindowMs
    ),
  };
}

/** cf-connecting-ip / x-forwarded-for 首项 */
export function registerClientIp(request) {
  const cf = request.headers.get("CF-Connecting-IP");
  if (cf && String(cf).trim()) return String(cf).trim();
  const xff = request.headers.get("X-Forwarded-For");
  if (xff && String(xff).trim()) {
    const first = String(xff).split(",")[0].trim();
    if (first) return first;
  }
  const rip = request.headers.get("x-real-ip");
  if (rip && String(rip).trim()) return String(rip).trim();
  return "unknown";
}

export async function phoneRateTag(env, phone) {
  const p = String(phone || "").trim();
  if (!p) return "unknown";
  return hmacHex(env, "register:phone:" + p);
}

export function rateLimitedJsonResponse(windowMs) {
  const retrySec = Math.max(1, Math.ceil(Number(windowMs || 60000) / 1000));
  return new Response(
    JSON.stringify({
      success: false,
      error: "请求过于频繁，请稍后再试",
      code: "RATE_LIMITED",
    }),
    {
      status: 429,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Retry-After": String(retrySec),
      },
    }
  );
}

function inviteAttemptBody(body) {
  if (!body || typeof body !== "object") return false;
  return body.inviteCode != null || body.invite_code != null;
}

/**
 * @returns {Promise<{ ok: true } | { ok: false, kind: string, windowMs: number }>}
 */
export async function checkRegisterRateLimits(env, request, phoneKey, body) {
  if (registerRateOff(env)) return { ok: true };
  const cfg = registerRateConfig(env);
  const ip = registerClientIp(request);

  if (
    !(await rateLimit(env, "register:ip:" + ip, {
      limit: cfg.ipLimit,
      windowMs: cfg.ipWindowMs,
    }))
  ) {
    console.warn("register-rate: limited kind=ip");
    return { ok: false, kind: "ip", windowMs: cfg.ipWindowMs };
  }

  const phone = getPhoneFromPhoneKey(phoneKey);
  const tag = await phoneRateTag(env, phone);
  if (
    !(await rateLimit(env, "register:phone:" + tag, {
      limit: cfg.phoneLimit,
      windowMs: cfg.phoneWindowMs,
    }))
  ) {
    console.warn("register-rate: limited kind=phone");
    return { ok: false, kind: "phone", windowMs: cfg.phoneWindowMs };
  }

  if (inviteAttemptBody(body)) {
    if (
      !(await rateLimit(env, "register:invite:" + ip, {
        limit: cfg.inviteLimit,
        windowMs: cfg.inviteWindowMs,
      }))
    ) {
      console.warn("register-rate: limited kind=invite");
      return { ok: false, kind: "invite", windowMs: cfg.inviteWindowMs };
    }
  }

  return { ok: true };
}