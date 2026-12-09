/**
 * POST /api/passkey/reauth
 * 为已用密码/邮箱登录的用户取得 5 分钟一次性 reauth 票据，用于绑定 passkey。
 *
 * body:
 *   { method: "password", phone, password }
 *   { method: "email",    phone, email, code }
 *
 * 密码分支复用现有 $kdf-sha256$ 校验；邮箱分支必须校验一次性验证码（不能只凭
 * phone+email 相同就发票据）。成功后返回 reauthToken 并设置 HttpOnly 票据 cookie。
 * 票据 = HMAC 签名 + nonce 记 D1，保证一次性。
 */

import { passkeyEnabled, reauthTtlMs } from "../../lib/passkey-config.js";
import { pickD1 } from "../../lib/passkey-d1.js";
import { pickKvBinding } from "../../lib/kv-binding.js";
import {
  kvUserStatusGate,
  readKvUser,
  assertPhoneKey,
  verifyPasswordArgon2idEncodedFlexible,
} from "../../lib/kv-secure.js";
import { normalizePasswordForAuth } from "../../lib/password-normalize.js";
import {
  issueReauthTicket,
  verifyEmailReauthCode,
  normalizeEmail,
} from "../../lib/passkey-auth.js";
import {
  canonicalUserKey,
  notConfiguredResponse,
} from "../../lib/passkey-userkey.js";
import {
  jsonResponse,
  methodNotAllowed,
  disabled,
  notConfigured,
  unauthorized,
  fail,
} from "../../lib/passkey-resp.js";
import { rateLimit, clientBucketId } from "../../lib/passkey-rate.js";

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") return methodNotAllowed();
  if (!passkeyEnabled(env)) return disabled();

  const d1 = pickD1(env);
  if (!d1) return notConfigured();

  let body = {};
  try {
    body = await request.json();
  } catch {
    return fail(400);
  }

  const ok = await rateLimit(env, "reauth:" + clientBucketId(request), {
    limit: 10,
    windowMs: 60000,
  });
  if (!ok) return fail(429);

  const method = String(body.method || "").trim();
  if (method !== "password" && method !== "email") return fail(400);

  const phone = String(body.phone || "").trim();
  if (!phone) return fail(400);
  const key = "phone:" + phone.replace(/\D/g, "");
  try {
    assertPhoneKey(key);
  } catch {
    return fail(400);
  }

  try {
    let userKey = key;
    let userUuid = "";

    if (method === "password") {
      const kv = pickKvBinding(env);
      if (!kv) return notConfigured();
      const password = body.password != null ? String(body.password) : "";
      if (!password) return fail(400);
      const row = await readKvUser(kv, env, key);
      if (!row || !row.value) return unauthorized();

      const value = row.value;
      const pwdHash = value.pwd_hash != null ? String(value.pwd_hash) : "";
      const pwdRaw = value.pwd != null ? String(value.pwd) : "";
      let verified = false;
      if (pwdHash) {
        verified = await verifyPasswordArgon2idEncodedFlexible(password, pwdHash);
      } else if (pwdRaw && pwdRaw.charAt(0) === "$") {
        verified = await verifyPasswordArgon2idEncodedFlexible(password, pwdRaw);
      } else if (pwdRaw !== "") {
        verified =
          normalizePasswordForAuth(pwdRaw) === normalizePasswordForAuth(password);
      }
      if (!verified) return unauthorized();

      /* 登录门禁（拍板 T5）：密码已 verified===true，issueReauthTicket 之前必须查该条
         KV Metadata 的 status，仅整数 ===1 放行；不过则不发 ticket、不设 cookie，
         直接回四句原文。密码错误的 unauthorized 路径未改动。 */
      const gate = kvUserStatusGate(row.metadata || {});
      if (gate.allowed !== true) {
        return jsonResponse({
          ok: false,
          error_code: "user_status",
          error_msg: gate.error_msg,
          status_code: gate.status_code,
        });
      }
      userKey = key;
      userUuid = value.uuid != null ? String(value.uuid) : "";
    } else {
      // email 分支：必须消费有效的一次性邮箱码
      const email = String(body.email || "").trim();
      const code = String(body.code || "").trim();
      if (!email || !code) return fail(400);
      const granted = await verifyEmailReauthCode(d1, { email, code });
      if (!granted) return unauthorized();
      // 交叉核对：票据绑定的账号邮箱 == 请求邮箱
      /* 登录门禁（拍板 T5b fail-closed）：读不到 metadata.status 就不是整数 1，
         不得发 ticket。KV 未绑、readKvUser 失败、或没有这条 row → 一律 HTTP200
         {ok:false, error_code:'user_status', error_msg:'账号未激活', status_code:0}。
         读到 row 后仍用 kvUserStatusGate，allowed!==true 返回四句原文。
         邮箱码校验失败的 unauthorized 与邮箱不一致的 unauthorized 路径未改动。 */
      const kv = pickKvBinding(env);
      const gateRow = kv ? await readKvUser(kv, env, key).catch(() => null) : null;
      if (!gateRow || !gateRow.value) {
        return jsonResponse({
          ok: false,
          error_code: "user_status",
          error_msg: "账号未激活",
          status_code: 0,
        });
      }
      const stored = normalizeEmail(gateRow.value.email);
      if (stored && stored !== normalizeEmail(email)) return unauthorized();
      userUuid = gateRow.value.uuid != null ? String(gateRow.value.uuid) : "";
      const gate = kvUserStatusGate(gateRow.metadata || {});
      if (gate.allowed !== true) {
        return jsonResponse({
          ok: false,
          error_code: "user_status",
          error_msg: gate.error_msg,
          status_code: gate.status_code,
        });
      }
      userKey = granted.userKey || key;
    }

    /**
     * 写入侧归一：reauth 票据对应的 auth_sessions.user_key 一律存 canonical（uk:{HMAC}）。
     * 缺 HMAC_SECRET ⇒ fail-closed（500 + server_not_configured），绝不回落写明文。
     */
    let storedUserKey;
    try {
      storedUserKey = await canonicalUserKey(env, userKey);
    } catch (e) {
      return notConfiguredResponse(env, "passkey/reauth", e);
    }

    let ticket;
    try {
      ticket = await issueReauthTicket(env, d1, {
        userKey: storedUserKey,
        userUuid,
        mfaLevel: 1,
      });
    } catch (e) {
      // HMAC_SECRET 缺失是**配置**问题 ⇒ 走 server_not_configured（可诊断），不混进通用 500。
      const msg = String((e && e.message) || "");
      if (msg.indexOf("HMAC_SECRET") >= 0) {
        return notConfiguredResponse(env, "passkey/reauth", e);
      }
      throw e;
    }

    const isSecure = new URL(request.url).protocol === "https:";
    const cookieName = isSecure ? "__Host-pk_reauth" : "pk_reauth";
    const cookieValue = `${cookieName}=${encodeURIComponent(ticket.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.round(reauthTtlMs(env) / 1000))}${isSecure ? "; Secure" : ""}`;

    return jsonResponse(
      {
        ok: true,
        expiresAt: ticket.expiresAt,
        reauthToken: ticket.token,
      },
      200,
      { "Set-Cookie": cookieValue }
    );
  } catch (e) {
    console.error("[passkey/reauth]", e);
    return fail(500);
  }
}