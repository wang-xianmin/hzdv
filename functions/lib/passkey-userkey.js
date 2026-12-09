/**
 * Passkey D1 `user_key` 形态适配层（uk: HMAC 盲化）。
 *
 * 背景：KV 域早已盲化（kv-secure.js 的 phoneToStorageKey = uk:{HMAC(HMAC_SECRET,"phone:"+phone)}，
 * writeKvUser 只写 uk:，readKvUser 先 uk: 后旧 phone: 只读双读）；但 D1 passkey 域
 * **四张表**（auth_sessions / passkey_challenges / passkey_credentials / passkey_qr_sessions）
 * 仍原样落明文 phone:<digits> ⇒ D1 侧一次导出即可把「手机号 ↔ 凭据 id ↔ 登录时间线」
 * 整链关联，KV 盲化的意义被旁路归零。
 *
 * 本模块把「派生 / 双形 / 反向映射 / 投影」四件事收敛到**一处**，避免 19 个落点
 * 各写一套口径而漂移（口径漂移正是 be3487a 事故的成因模式）。
 *
 * 三种形态：
 *   storage  = "uk:<64 hex>"      D1 **新写**一律用它（不可逆，隐私盲化）
 *   logical  = "phone:<digits>"   逻辑键 / 对外 body 出口 / 掩码 / KV 交互
 *   canonical = 优先 storage      内部计算的主形态
 *
 * 硬规矩：
 *   - 派生**只认** kv-secure 的 phoneToStorageKey（禁本地复刻 HMAC、禁手拼 uk: 串）
 *   - 写入侧 canonicalUserKey 缺 HMAC_SECRET 时 **throw**（fail-closed，禁回落明文）
 *   - 读取侧 userKeyForms 永不 throw（给能给的形态，读不到就少给）
 *   - 形态归一**只在有 env 的调用方做一次** ⇒ 同一 ceremony 内天然同值传递
 */

import {
  phoneToStorageKey,
  isUkStorageKey,
  isLegacyPhoneStorageKey,
  readKvUserByStorageKey,
} from "./kv-secure.js";
import { jsonResponse } from "./passkey-resp.js";

/** logical 形态：phone:<6..20 位数字> */
const LOGICAL_RE = /^phone:\d{6,20}$/;

/** 写入侧 fail-closed 的错误码（D3=A） */
export const ERR_NOT_CONFIGURED = "server_not_configured";

/* ------------------------------------------------------------------ */
/* 写入侧：canonical（fail-closed）                                    */
/* ------------------------------------------------------------------ */

/**
 * 写入用的唯一形态（canonical）。
 *   - 已是 uk: ⇒ 原样返回（幂等）
 *   - phone: ⇒ 用 kv-secure 的 phoneToStorageKey 派生
 *   - 其它 / 派生失败（缺 HMAC_SECRET）⇒ **throw**（fail-closed，禁回落写明文）
 *
 * @param {any} env
 * @param {string} userKey
 * @returns {Promise<string>}
 */
export async function canonicalUserKey(env, userKey) {
  const key = String(userKey == null ? "" : userKey);
  if (isUkStorageKey(key)) return key;
  if (isLegacyPhoneStorageKey(key)) {
    // phoneToStorageKey 内部：缺 HMAC_SECRET 时 hmacHex throw "HMAC_SECRET missing"
    return await phoneToStorageKey(env, key);
  }
  throw new Error("Invalid user_key for passkey storage");
}

/** best-effort canonical：派生失败返回 ""（**只用于读取侧**，绝不用于写入）。 */
async function canonicalUserKeySafe(env, userKey) {
  try {
    return await canonicalUserKey(env, userKey);
  } catch {
    return "";
  }
}

/**
 * 写入侧 fail-closed 的统一表现（D3=A）：HTTP 500 + error_code=server_not_configured + warn。
 * 绝不回落写明文、绝不 200。
 */
export function notConfiguredResponse(env, where, err) {
  console.warn(
    "[passkey-userkey] " + String(where || "write") + " fail-closed: " + ERR_NOT_CONFIGURED +
      "（HMAC_SECRET 缺失 ⇒ 禁回落明文写入）",
    err && err.message ? err.message : ""
  );
  return jsonResponse(
    {
      ok: false,
      error_code: ERR_NOT_CONFIGURED,
      error_msg: "服务端未配置通行密钥存储密钥",
    },
    500
  );
}

/* ------------------------------------------------------------------ */
/* 反向映射：uk: ⇒ phone:<digits>                                      */
/* ------------------------------------------------------------------ */

/**
 * 反向映射：storage 形态 ⇒ logical 形态。
 * uk: 是 HMAC，**不可逆** ⇒ 必须回 KV 读一次，取记录内的 logicalKey。
 * 取不到（KV 未绑 / 记录未加密 / 记录损坏）⇒ 空串（绝不把 uk: 串当手机号）。
 *
 * @param {any} env
 * @param {any} kv Workers KV 绑定（可为 null）
 * @param {string} userKey
 * @returns {Promise<string>} "phone:<digits>" 或 ""
 */
export async function logicalUserKey(env, kv, userKey) {
  const key = String(userKey == null ? "" : userKey);
  if (!key) return "";
  if (isLegacyPhoneStorageKey(key)) return key;
  if (!isUkStorageKey(key)) return "";
  if (!kv) return "";
  try {
    const row = await readKvUserByStorageKey(kv, env, key);
    const lk = row && row.logicalKey != null ? String(row.logicalKey) : "";
    return LOGICAL_RE.test(lk) ? lk : "";
  } catch (e) {
    console.warn("[passkey-userkey] 反向映射失败（uk: ⇒ phone:）:", e && e.message);
    return "";
  }
}

/**
 * storage 形态 ⇒ 裸手机号（digits）。
 * legacy 形态零成本直取；uk: 形态走一次 KV 读。
 * 取不到 ⇒ 空串（**禁** digit-stripping 变形，见雷 C）。
 */
export async function phoneFromUserKey(env, kv, userKey) {
  const logical = await logicalUserKey(env, kv, userKey);
  return phoneFromLogicalKey(logical);
}

/** logical 形态 ⇒ 裸手机号（digits）。非 logical ⇒ 空串。 */
export function phoneFromLogicalKey(logicalKey) {
  const s = String(logicalKey == null ? "" : logicalKey);
  const m = /^phone:(\d{6,20})$/.exec(s);
  return m ? m[1] : "";
}

/** 行 ⇒ logical 形态：优先 row.logicalKey（KV 行），其次 row.user_key（D1 行且是 legacy 形态）。 */
export function logicalKeyFromRow(row) {
  if (!row) return "";
  const lk = row.logicalKey != null ? String(row.logicalKey) : "";
  if (LOGICAL_RE.test(lk)) return lk;
  const uk = row.user_key != null ? String(row.user_key) : "";
  if (LOGICAL_RE.test(uk)) return uk;
  return "";
}

/* ------------------------------------------------------------------ */
/* 读取侧：双形集合                                                    */
/* ------------------------------------------------------------------ */

/**
 * 所有可能落在 D1 里的等价形态（去空串、去重）。
 *   - 来源是 phone: ⇒ { phone:, uk: }（uk 需 HMAC_SECRET；缺失则只有 phone:）
 *   - 来源是 uk:   ⇒ { uk: } + 反向映射取回 phone:（一次 KV 读；读不到就只有 uk:）
 * 永不 throw（读取侧降级不致命；写入侧另有 fail-closed）。
 *
 * @returns {Promise<string[]>}
 */
export async function userKeyForms(env, kv, userKey) {
  const forms = [];
  const push = (v) => {
    const s = String(v == null ? "" : v);
    if (!s) return;
    if (forms.indexOf(s) < 0) forms.push(s);
  };
  const key = String(userKey == null ? "" : userKey);
  if (isUkStorageKey(key)) {
    push(key);
    const logical = await logicalUserKey(env, kv, key);
    push(logical);
    if (logical) push(await canonicalUserKeySafe(env, logical));
  } else if (isLegacyPhoneStorageKey(key)) {
    push(key);
    push(await canonicalUserKeySafe(env, key));
  }
  return forms;
}

/** 双形集合里的 logical 形态（没有则空串）。 */
export function logicalOf(forms) {
  for (const f of forms || []) {
    if (isLegacyPhoneStorageKey(f)) return f;
  }
  return "";
}

/** 双形集合里的 storage 形态（没有则空串）。 */
export function storageOf(forms) {
  for (const f of forms || []) {
    if (isUkStorageKey(f)) return f;
  }
  return "";
}

/**
 * 查询用的 user_key 候选（显式过滤空串）。
 * 空串会匹配 `user_key = ''` 的行 ⇒ 绝不能进 IN 列表。
 * 空数组 ⇒ 调用方必须短路（`IN ()` 是 SQL 语法错误）。
 */
export function queryUserKeys(forms) {
  const out = [];
  for (const f of forms || []) {
    const s = String(f == null ? "" : f);
    if (!s) continue;
    if (out.indexOf(s) < 0) out.push(s);
  }
  return out;
}
