/**
 * 注册接口多维限速（FIX29/30）：KV 共享计数（跨 isolate 生效）。
 * key = rgrl:<dim>:<tag>:<windowIdx>；禁止明文手机号入 key（phone 维用 HMAC tag）。
 */

import { pickKvBinding } from "./kv-binding.js";
import { hmacHex } from "./kv-secure.js";
import { getPhoneFromPhoneKey } from "./group-index.js";

const RATE_KEY_PREFIX = "rgrl:";

/** 缺省 IP 30 次 / 10 分钟（共用出口 IP）；REGISTER_RATE_IP_LIMIT 可覆盖 */
const DEFAULTS = {
  ipLimit: 30,
  ipWindowMs: 600000,
  phoneLimit: 3,
  phoneWindowMs: 3600000,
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

/** 未设 env 键时用 fallback；设了则 parse（邀请维默认跟随 IP） */
function envIntIfSet(env, key, fallback) {
  const e = env || {};
  if (!Object.prototype.hasOwnProperty.call(e, key)) return fallback;
  const raw = e[key];
  if (raw == null || String(raw).trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function registerRateConfig(env) {
  const e = env || {};
  const ipLimit = envInt(e, "REGISTER_RATE_IP_LIMIT", DEFAULTS.ipLimit);
  const ipWindowMs = envInt(e, "REGISTER_RATE_IP_WINDOW_MS", DEFAULTS.ipWindowMs);
  return {
    ipLimit,
    ipWindowMs,
    phoneLimit: envInt(e, "REGISTER_RATE_PHONE_LIMIT", DEFAULTS.phoneLimit),
    phoneWindowMs: envInt(
      e,
      "REGISTER_RATE_PHONE_WINDOW_MS",
      DEFAULTS.phoneWindowMs
    ),
    // 邀请码尝试默认与 IP 同限同窗；REGISTER_RATE_INVITE_* 可单独覆盖
    inviteLimit: envIntIfSet(e, "REGISTER_RATE_INVITE_LIMIT", ipLimit),
    inviteWindowMs: envIntIfSet(e, "REGISTER_RATE_INVITE_WINDOW_MS", ipWindowMs),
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

function rateKeyTag(tag) {
  return String(tag || "unknown").replace(/:/g, "_");
}

/** @internal gate / 单测 */
export function registerRateKvKey(dim, tag, windowIdx) {
  return RATE_KEY_PREFIX + dim + ":" + rateKeyTag(tag) + ":" + windowIdx;
}

function windowTtlSec(now, windowMs) {
  const windowIdx = Math.floor(now / windowMs);
  const winEnd = (windowIdx + 1) * windowMs;
  return Math.max(60, Math.ceil((winEnd - now) / 1000));
}

/**
 * KV 共享计数：get → 若 count>=limit 拒绝；否则 put(count+1)。
 * KV 缺失或读写异常 ⇒ fail-open（warn）。
 * @returns {Promise<boolean>} true=放行，false=应 429
 */
export async function consumeRegisterRateSlot(env, dim, tag, limit, windowMs) {
  const kv = pickKvBinding(env);
  if (!kv) {
    console.warn("register-rate: kv missing, fail-open dim=" + dim);
    return true;
  }
  const now = Date.now();
  const windowIdx = Math.floor(now / windowMs);
  const key = registerRateKvKey(dim, tag, windowIdx);
  const ttl = windowTtlSec(now, windowMs);

  let raw = null;
  try {
    raw = await kv.get(key);
  } catch (e) {
    console.warn("register-rate: kv get failed, fail-open dim=" + dim, e);
    return true;
  }

  const count =
    raw != null && String(raw).trim() !== ""
      ? Math.max(0, Math.floor(Number(raw)) || 0)
      : 0;
  if (count >= limit) {
    return false;
  }

  try {
    await kv.put(key, String(count + 1), { expirationTtl: ttl });
  } catch (e) {
    console.warn("register-rate: kv put failed, fail-open dim=" + dim, e);
    return true;
  }
  return true;
}

/**
 * @returns {Promise<{ ok: true } | { ok: false, kind: string, windowMs: number }>}
 */
export async function checkRegisterRateLimits(env, request, phoneKey, body) {
  if (registerRateOff(env)) return { ok: true };
  const cfg = registerRateConfig(env);
  const ip = registerClientIp(request);

  if (
    !(await consumeRegisterRateSlot(
      env,
      "ip",
      ip,
      cfg.ipLimit,
      cfg.ipWindowMs
    ))
  ) {
    console.warn("register-rate: limited kind=ip");
    return { ok: false, kind: "ip", windowMs: cfg.ipWindowMs };
  }

  const phone = getPhoneFromPhoneKey(phoneKey);
  const tag = await phoneRateTag(env, phone);
  if (
    !(await consumeRegisterRateSlot(
      env,
      "phone",
      tag,
      cfg.phoneLimit,
      cfg.phoneWindowMs
    ))
  ) {
    console.warn("register-rate: limited kind=phone");
    return { ok: false, kind: "phone", windowMs: cfg.phoneWindowMs };
  }

  if (inviteAttemptBody(body)) {
    if (
      !(await consumeRegisterRateSlot(
        env,
        "invite",
        ip,
        cfg.inviteLimit,
        cfg.inviteWindowMs
      ))
    ) {
      console.warn("register-rate: limited kind=invite");
      return { ok: false, kind: "invite", windowMs: cfg.inviteWindowMs };
    }
  }

  return { ok: true };
}