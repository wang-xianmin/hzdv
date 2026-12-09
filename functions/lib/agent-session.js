/**
 * 企业 Agent 会话态解析 + 录制门禁（大表 / QA 附件 写入口共用）。
 *
 * 依据草案 R8（.agents/draft_coder_988073882a53.md §3 S1 / §2）：
 * - 写入口顺序写死：resolveSessionPhone → loadOpsUser（空用户/禁用拒绝）→ 一致性 → persistEnabled → 业务。
 * - 任何一步失败都必须「前置、零副作用」（无 R2 put、无 stash、无 D1 写）。
 *
 * 本仓既有的会话载体（取证结论，R8-MF3 映射规则落地）：
 * 1) hz_auth Cookie / Authorization: Bearer —— functions/lib/auth-token.js 签发的 HMAC 令牌（v1.<payload>.<sig>），
 *    payload 内 p = 手机号；本文件直接复用 verifyAuthToken 校验签名与过期。
 * 2) hzdv_session / __Host-hzdv_session Cookie 或 Bearer —— functions/lib/passkey-auth.js 的 D1 auth_sessions 会话，
 *    token 只存 SHA-256，user_key = "phone:<digits>"。
 * 3) 新格式 KV 会话 —— 键 hzdv:session:{sid}，值 {phone, created_at, last_used_at, rev}（草案写死的统一新签发来源）。
 *    本仓目前没有任何登录入口签发该键，故仅做「读兼容」；rev 与 hzdv:session_rev:{phone} 比对，缺失按 0。
 *
 * SESSION_LEGACY_PREFIXES 取证结论：本仓没有「KV 里存手机号的旧会话前缀」——
 * scan-login / send-email-code / email-login-confirm 写入的裸 sessionId 记录是「登录半程凭证」
 * （pcStatus=processing / emailLoginPending），TTL ≤ 600s，一旦接受即等于承认半程登录为身份，故一律不纳入。
 * 既有「完整会话」只有上面 1)/2) 两种，已原生兼容，无需前缀表。
 */

import { pickKvBinding } from "./kv-binding.js";
import { pickD1Binding } from "./cloudflare-bindings.js";
import { verifyAuthToken } from "./auth-token.js";
import { loadOpsUser } from "./ops-auth.js";
import { sha256Hex } from "./passkey-crypto.js";
import { findActiveAuthGrant } from "./passkey-d1.js";
import { phoneFromUserKey } from "./passkey-userkey.js";

/** 新格式会话键前缀（草案写死） */
export const SESSION_KEY_PREFIX = "hzdv:session:";
/** 全局踢下线用的 rev 键前缀（草案写死） */
export const SESSION_REV_KEY_PREFIX = "hzdv:session_rev:";
/** 旧格式 KV 会话前缀表：取证为空（见文件头说明），保留常量位以便将来新增登录入口时填入 */
export const SESSION_LEGACY_PREFIXES = [];
/** 滑动续期 12h */
export const SESSION_TTL_SLIDING_MS = 43200000;
/** 绝对上限 7d */
export const SESSION_TTL_ABSOLUTE_MS = 604800000;
/** 滑动续期节流：5 分钟内不重写 last_used_at */
export const SESSION_REFRESH_MIN_INTERVAL_MS = 300000;

export const REASON_NO_SESSION_PHONE = "NO_SESSION_PHONE";
export const REASON_USER_NOT_FOUND = "USER_NOT_FOUND";
export const REASON_ACCOUNT_DISABLED = "ACCOUNT_DISABLED";
export const REASON_PHONE_SESSION_MISMATCH = "PHONE_SESSION_MISMATCH";

/** 录制门禁：A 类身份位（0x40） */
export const MASK_CLASS_A = 0x40;
/** 录制门禁：uA_Tier 下限 */
export const PERSIST_MIN_UA_TIER = 4;

function sessionError(status, code, message, hint) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  if (hint) err.hint = hint;
  return err;
}

export { sessionError as agentSessionError };

/** 统一错误响应体（前端按 code 分支） */
export function agentSessionErrorResponse(err) {
  const status = err && err.status ? Number(err.status) : 500;
  const code = String((err && err.code) || "").trim();
  const message = String((err && err.message) || err || "unknown error");
  const body = { success: false, error: message };
  if (code) body.code = code;
  if (err && err.hint) body.hint = String(err.hint);
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * 手机号归一：剥掉非数字字符，并加**长度守卫**（6–20 位）。
 *
 * 长度守卫是雷 C 的修复点：盲化后的 user_key（uk:<64 hex>）若被 digit-stripping
 * 取手机号，会被剥成 40 位数字串且 truthy ⇒ 下游 assertPhoneKey 抛 ⇒ agent OCR/ASR 500。
 * 越界一律返回 ""（fail-closed，不得把任意长数字串当手机号）。
 */
function normalizePhone(phone) {
  const digits = String(phone == null ? "" : phone).replace(/\D/g, "");
  if (digits.length < 6 || digits.length > 20) return "";
  return digits;
}

function parseCookieMap(header) {
  const out = {};
  String(header || "")
    .split(";")
    .forEach((pair) => {
      const idx = pair.indexOf("=");
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (k) out[k] = decodeURIComponent(v);
      }
    });
  return out;
}

/** 从请求里收集候选会话凭据（Bearer 优先，其次 Cookie，最后握手 ?sid=） */
export function collectSessionCandidates(request) {
  const out = [];
  const push = (v) => {
    const s = String(v == null ? "" : v).trim();
    if (s && out.indexOf(s) < 0) out.push(s);
  };
  let authz = "";
  try {
    authz = String(request.headers.get("authorization") || "").trim();
  } catch (e) {
    authz = "";
  }
  if (/^Bearer\s+/i.test(authz)) push(authz.replace(/^Bearer\s+/i, "").trim());

  let cookies = {};
  try {
    cookies = parseCookieMap(request.headers.get("cookie"));
  } catch (e) {
    cookies = {};
  }
  push(cookies["hz_auth"]);
  push(cookies["__Host-hzdv_session"]);
  push(cookies["hzdv_session"]);

  try {
    const url = new URL(request.url);
    push(url.searchParams.get("sid"));
  } catch (e) {
    /* ignore */
  }
  return out;
}

/** 旧格式会话值 → phone 的别名链（R8-MF3 写死） */
export function pickPhoneFromSessionValue(value) {
  if (!value || typeof value !== "object") return "";
  const cand = [value.phone, value.user_phone, value.mobile, value.phone_number];
  for (const c of cand) {
    const p = normalizePhone(c);
    if (p) return p;
  }
  return "";
}

async function readKvSession(env, sid) {
  const kv = pickKvBinding(env);
  if (!kv || !sid) return null;
  const raw = await kv.get(SESSION_KEY_PREFIX + sid);
  if (!raw) return null;
  let value = null;
  try {
    value = JSON.parse(String(raw));
  } catch (e) {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  return { value, kv, key: SESSION_KEY_PREFIX + sid };
}

async function readSessionRev(env, phone) {
  const kv = pickKvBinding(env);
  if (!kv) return 0;
  const raw = await kv.get(SESSION_REV_KEY_PREFIX + phone);
  if (!raw) return 0;
  try {
    const obj = JSON.parse(String(raw));
    return Number(obj && obj.rev) || 0;
  } catch (e) {
    return 0;
  }
}

/** 滑动续期（节流 5 分钟；绝对上限 7d 内才续） */
async function refreshKvSession(env, sess, phone) {
  const { kv, key, value } = sess;
  const now = Date.now();
  const lastUsed = Number(value.last_used_at) || 0;
  const created = Number(value.created_at) || now;
  if (now - lastUsed < SESSION_REFRESH_MIN_INTERVAL_MS) return;
  if (now - created >= SESSION_TTL_ABSOLUTE_MS) return;
  const ttlSec = Math.min(
    Math.floor(SESSION_TTL_SLIDING_MS / 1000),
    Math.max(60, Math.floor((SESSION_TTL_ABSOLUTE_MS - (now - created)) / 1000))
  );
  const next = Object.assign({}, value, {
    last_used_at: now,
    phone,
    created_at: created,
    rev: Number(value.rev) || 0,
  });
  try {
    await kv.put(key, JSON.stringify(next), { expirationTtl: ttlSec });
  } catch (e) {
    /* 续期失败不阻断业务 */
  }
}

/**
 * 解析会话 → phone（不查用户记录）。
 * @returns {Promise<{phone:string, sid:string, source:string, rev:number, created_at:number, last_used_at:number}>}
 */
export async function resolveSessionPhone(env, request) {
  const candidates = collectSessionCandidates(request);
  if (!candidates.length) {
    throw sessionError(401, REASON_NO_SESSION_PHONE, "缺少会话凭据");
  }

  for (const tok of candidates) {
    // 1) hz_auth 站点令牌（v1.<payload>.<sig>）
    if (tok.indexOf("v1.") === 0) {
      let verified = null;
      try {
        verified = await verifyAuthToken(env, tok);
      } catch (e) {
        verified = null;
      }
      if (verified && verified.phone) {
        return {
          phone: normalizePhone(verified.phone),
          sid: "",
          source: "hz_auth",
          rev: 0,
          created_at: Number(verified.iat || 0) * 1000,
          last_used_at: Date.now(),
        };
      }
      continue;
    }

    // 2) 新格式 KV 会话 hzdv:session:{sid}
    const sess = await readKvSession(env, tok).catch(() => null);
    if (sess) {
      const phone = pickPhoneFromSessionValue(sess.value);
      if (!phone) {
        throw sessionError(401, REASON_NO_SESSION_PHONE, "会话缺少手机号");
      }
      const rev = Number(sess.value.rev) || 0;
      const curRev = await readSessionRev(env, phone);
      if (curRev && curRev !== rev) {
        throw sessionError(401, REASON_NO_SESSION_PHONE, "会话已被撤销");
      }
      await refreshKvSession(env, sess, phone);
      return {
        phone,
        sid: tok,
        source: "kv_session",
        rev,
        created_at: Number(sess.value.created_at) || Date.now(),
        last_used_at: Number(sess.value.last_used_at) || Date.now(),
      };
    }

    // 3) 旧格式 KV 会话前缀（当前取证为空；留位）
    for (const prefix of SESSION_LEGACY_PREFIXES) {
      const legacy = await readKvSession(env, prefix + tok).catch(() => null);
      if (!legacy) continue;
      const phone = pickPhoneFromSessionValue(legacy.value);
      if (!phone) break;
      return {
        phone,
        sid: tok,
        source: "legacy_session",
        rev: Number(legacy.value.rev) || 0,
        created_at: Number(legacy.value.created_at) || Date.now(),
        last_used_at: Number(legacy.value.last_used_at) || Date.now(),
      };
    }

    // 4) D1 auth_sessions（通行密钥会话）
    const d1 = pickD1Binding(env);
    if (d1) {
      try {
        const tokenHash = await sha256Hex(tok);
        const row = await findActiveAuthGrant(d1, tokenHash, ["session"]);
        if (row && row.user_key) {
          /* P4（雷 C 修复点）：user_key 可能是盲化后的 uk: 形态 ⇒ **禁止** digit-stripping
             取手机号（uk:9f8e… 会被剥成 40 位数字串并被当成合法手机号 ⇒ assertPhoneKey throw
             ⇒ agent OCR/ASR 500）。legacy phone: 形态零成本直取；uk: 形态走一次 KV 读
             反向映射取回 logicalKey，并带 /^\d{6,20}$/ 长度守卫。 */
          const phone = await phoneFromUserKey(env, pickKvBinding(env), String(row.user_key));
          if (phone) {
            return {
              phone,
              sid: tok,
              source: "d1_session",
              rev: 0,
              created_at: Number(row.created_at) || Date.now(),
              last_used_at: Date.now(),
            };
          }
        }
      } catch (e) {
        /* 继续下一个候选 */
      }
    }
  }

  throw sessionError(401, REASON_NO_SESSION_PHONE, "会话无效或已过期");
}

/**
 * 会话 + 用户记录全链（R8-MF4）。
 * 顺序写死：resolveSessionPhone → loadOpsUser（USER_NOT_FOUND / ACCOUNT_DISABLED）→ 一致性。
 */
export async function requireAgentSession(env, request, body) {
  const session = await resolveSessionPhone(env, request);
  if (!session.phone) {
    throw sessionError(401, REASON_NO_SESSION_PHONE, "会话缺少手机号");
  }

  let user = null;
  try {
    user = await loadOpsUser(env, session.phone);
  } catch (err) {
    if (err && Number(err.status) === 404) {
      throw sessionError(401, REASON_USER_NOT_FOUND, "用户不存在或已注销");
    }
    throw err;
  }
  if (!user) {
    throw sessionError(401, REASON_USER_NOT_FOUND, "用户不存在或已注销");
  }

  // 注销(3) / 封禁(2) 一律拒绝；未激活(0 或缺失)按现网注册口径放行
  const meta = user.metadata || {};
  const status = Number(String(meta.status != null ? meta.status : (user.value || {}).status ?? "").trim());
  if (status === 3 || status === 2) {
    throw sessionError(403, REASON_ACCOUNT_DISABLED, status === 3 ? "账号已注销" : "账号已封禁");
  }

  // user.phone 派生自 session.phone（同样的数字），normalizePhone 的长度守卫不会误伤；
  // 兜底回 session.phone，保证 canonical 永不为空串。
  const canonical = normalizePhone(user.phone || session.phone) || session.phone;
  if (canonical && canonical !== session.phone) {
    throw sessionError(403, REASON_PHONE_SESSION_MISMATCH, "请求手机号与会话不一致");
  }

  // 请求体手机号仅做一致性比对，不作身份。
  // 这里刻意用裸 digit-stripping（不走带长度守卫的 normalizePhone）：
  // 「长度越界」应当被当成**不一致**（403），而不是被守卫吞成空串后放行。
  const asked = body && (body.phone != null ? body.phone : "");
  if (asked != null && String(asked).trim() !== "") {
    const askedDigits = String(asked).replace(/\D/g, "");
    if (askedDigits && askedDigits !== canonical) {
      throw sessionError(403, REASON_PHONE_SESSION_MISMATCH, "请求手机号与会话不一致");
    }
  }

  return {
    phone: canonical,
    sid: session.sid || "",
    source: session.source,
    user,
  };
}

/** 读系统参数（user_settings.__system__） */
export async function readSystemSettings(env, d1) {
  const db = d1 || pickD1Binding(env);
  if (!db) return {};
  try {
    const row = await db
      .prepare("SELECT settings_json FROM user_settings WHERE user_id = ?")
      .bind("__system__")
      .first();
    if (!row || !row.settings_json) return {};
    const obj = JSON.parse(String(row.settings_json));
    return obj && typeof obj === "object" ? obj : {};
  } catch (e) {
    return {};
  }
}

/**
 * 录制总开关判定（N7/N8 口径）：
 * persistEnabled = agentChatRecordEnabled（总开关，默认开） && (typeMask & 0x40) !== 0 && uA_Tier >= 4
 */
export function persistEnabledFor(user, settings) {
  return persistGateFor(user, settings).enabled;
}

/**
 * 门禁判定 + 原因码（区分「总开关关」recording_disabled 与「不在 gate」not_gate）。
 * @returns {{enabled:boolean, reason:string}}
 */
export function persistGateFor(user, settings) {
  const s = settings || {};
  const sw = s.agentChatRecordEnabled;
  const enabled = sw === undefined || sw === null ? true : !(Number(sw) === 0 || sw === false);
  if (!enabled) return { enabled: false, reason: "recording_disabled" };
  const typeMask = Number((user && user.typeMask) || 0);
  if ((typeMask & MASK_CLASS_A) === 0) return { enabled: false, reason: "not_gate" };
  const meta = (user && user.metadata) || {};
  const tier = Number(meta.uA_Tier != null ? meta.uA_Tier : meta.ua_tier);
  if (!isFinite(tier) || tier < PERSIST_MIN_UA_TIER) {
    return { enabled: false, reason: "not_gate" };
  }
  return { enabled: true, reason: "" };
}

/** 一次性算出门禁 + 快照（写 conversation.gate_json） */
export async function resolvePersistGate(env, d1, user) {
  const settings = await readSystemSettings(env, d1);
  const verdict = persistGateFor(user, settings);
  const meta = (user && user.metadata) || {};
  const gate = {
    enabled: verdict.enabled,
    typeMask: Number((user && user.typeMask) || 0),
    uA_Tier: Number(meta.uA_Tier != null ? meta.uA_Tier : 0) || 0,
    agentChatRecordEnabled:
      settings.agentChatRecordEnabled === undefined || settings.agentChatRecordEnabled === null
        ? 1
        : Number(settings.agentChatRecordEnabled) || 0,
    at: Date.now(),
  };
  return { enabled: verdict.enabled, reason: verdict.reason, gate, settings };
}
