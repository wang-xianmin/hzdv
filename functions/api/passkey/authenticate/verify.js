/**
 * POST /api/passkey/authenticate/verify
 * 验证 assertion、原子消费 challenge、CAS 更新 signCount 并创建 auth_session。
 *
 * 身份绝不信任客户端 user id / phone / uuid：一律服务端按 credentialId 反查绝对映射。
 * credetialId 未知或签名失败 → 返回完全相同的模糊响应（防枚举；status/body 一致）。
 *
 * 安全校验（hard_rules）：clientDataJSON.type=='webauthn.get'、challenge 一致、
 * origin 白名单、rpIdHash==SHA256(rpId)、UP=true、status='active'、
 * BE=0/BS=1 拒绝；signCount=0 跳过递增、>0 必须严格递增（库内 + CAS 双重校验）；
 * 成功后一次性消费 challenge + CAS 更新 + 建 session（D1 batch 原子）。
 */

import { verifyAuthenticationResponse } from "@simplewebauthn/server";
import {
  passkeyEnabled,
  rpId,
  isAllowedOrigin,
  sessionTtlMs,
} from "../../../lib/passkey-config.js";
import {
  pickD1,
  getChallenge,
  findActiveCredentialById,
  loginAtomic,
} from "../../../lib/passkey-d1.js";
import {
  jsonResponse,
  methodNotAllowed,
  disabled,
  notConfigured,
  fail,
  VAGUE_FAIL,
} from "../../../lib/passkey-resp.js";
import {
  bytesFromBase64Url,
  stringFromBytes,
  sha256Hex,
  timingSafeEqualHex,
  parseAuthDataFlags,
  randomBase64Url,
} from "../../../lib/passkey-crypto.js";
import { rateLimit, clientBucketId } from "../../../lib/passkey-rate.js";
import { pickKvBinding } from "../../../lib/kv-binding.js";
import { kvUserStatusGate, readKvUserByStorageKey } from "../../../lib/kv-secure.js";
import { roleOf } from "../../../lib/auth-roles.js";
import { issueSiteAuthToken, buildClearMfaCookie } from "../../../lib/auth-token.js";
import {
  canonicalUserKey,
  logicalKeyFromRow,
  phoneFromLogicalKey,
  notConfiguredResponse,
} from "../../../lib/passkey-userkey.js";

/** 未知 credentialId 与签名失败共用的同一模糊响应（防枚举）。 */
function authFail(status, env, stage) {
  if (env && env.PASSKEY_DEBUG_TRACE === "1") console.error("[authn/verify] reject@" + stage);
  return jsonResponse({ ok: false, error: VAGUE_FAIL }, status);
}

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

  const ok = await rateLimit(env, "authn-verify:" + clientBucketId(request), {
    limit: 20,
    windowMs: 60000,
  });
  if (!ok) return fail(429);

  const ceremonyId = String(body.ceremonyId || "");
  const credential = body && body.credential ? body.credential : null;
  if (!ceremonyId || !credential || !credential.response) return fail(400);

  try {
    const row = await getChallenge(d1, ceremonyId);
    if (!row) return authFail(400, env, "no_challenge"); // 一次性消费 / 未知 ceremony
    if (Date.now() > Number(row.expires_at)) return authFail(400, env, "expired");

    // --- clientDataJSON 校验 ---
    let clientData;
    let clientDataBytes;
    try {
      clientDataBytes = bytesFromBase64Url(credential.response.clientDataJSON);
      clientData = JSON.parse(stringFromBytes(clientDataBytes));
    } catch {
      return authFail(400, env, "cdj_parse");
    }
    if (!clientData || clientData.type !== "webauthn.get") return authFail(400, env, "cdj_type");
    const cdChallenge = String(clientData.challenge || "");
    const cdOrigin = String(clientData.origin || "");
    if (!isAllowedOrigin(env, cdOrigin)) return authFail(400, env, "origin_whitelist");
    const challengeHash = await sha256Hex(cdChallenge);
    if (!timingSafeEqualHex(challengeHash, String(row.challenge_hash))) {
      return authFail(400, env, "challenge_hash");
    }

    // --- authenticatorData flags ---
    let authData = null;
    try {
      authData = bytesFromBase64Url(credential.response.authenticatorData);
      if (authData.length < 37) authData = null;
    } catch {
      authData = null;
    }
    if (!authData) return authFail(400, env, "authdata_missing");
    const flags = parseAuthDataFlags(authData);
    if (!flags || !flags.up) return authFail(400, env, "flags_up");
    if ((flags.be ? 1 : 0) === 0 && (flags.bs ? 1 : 0) === 1) return authFail(400, env, "be0_bs1");

    // --- credentialId 服务端绝对映射 ---
    const credentialId = String(credential.id || "");
    if (!credentialId) return authFail(400, env, "no_cred_id");
    const cred = await findActiveCredentialById(d1, credentialId);
    // 未知 credentialId：与签名失败返回同一模糊响应（防枚举）
    if (!cred) return authFail(401, env, "unknown_credential");

    // BE 与注册时一致校验；status='active' 已由 findActiveCredentialById 保证
    if ((flags.be ? 1 : 0) !== (cred.backup_eligible ? 1 : 0)) return authFail(401, env, "be_mismatch");

    const expectedRPID = String(row.rp_id || rpId(env));
    const storedCounter = Number(cred.sign_count) || 0;
    let publicKey;
    try {
      publicKey = bytesFromBase64Url(cred.public_key_cose);
    } catch {
      return authFail(401, env, "pubkey_decode");
    }

    const verification = await verifyAuthenticationResponse({
      response: credential,
      expectedChallenge: cdChallenge,
      expectedOrigin: cdOrigin,
      expectedRPID,
      credential: {
        id: credentialId,
        publicKey,
        counter: storedCounter,
      },
      requireUserVerification: false,
    });
    if (!verification || verification.verified !== true) {
      return authFail(401, env, "verify_false");
    }
    const ai = (verification && verification.authenticationInfo) || {};
    const newCounter = Number(ai.newCounter) || 0;

    // signCount 策略（库内已做 >0 时必须严格递增；这里再按需重申语义）
    if (storedCounter > 0 && newCounter <= storedCounter) {
      return authFail(401, env, "clone_counter"); // 克隆/回退检测
    }

    /* 登录门禁（拍板 T4）：签名验证已证明身份，loginAtomic 发 session 之前必须查
       该用户 KV Metadata 的 status，仅整数 ===1 放行。KV 未绑 / 读失败 / 无此用户
       一律 fail-closed 按「账号未激活」，绝不 loginAtomic、不用 authFail 盖掉原文。
       未知凭据的模糊失败（防枚举）在此之前，未改动。 */
    const kv = pickKvBinding(env);
    let gateRow = null;
    if (kv) {
      try {
        // 双格式自适应：storage 形态（uk:）与 legacy 形态（phone:）都能读。
        // 用 readKvUser 会踩雷：readKvUser 第一行 assertPhoneKey 对 uk: 串**同步 throw**
        // （发生在双读兜底之前）⇒ 被下面的 catch 吞掉 ⇒ gateRow=null ⇒ 门禁永远 fail-closed
        // ⇒ 本机通行密钥登录全断（一律「账号未激活」）。
        gateRow = await readKvUserByStorageKey(kv, env, String(cred.user_key));
      } catch (e) {
        console.error("[authn/verify] gate readKvUser failed:", e && e.message);
      }
    }
    const gate = gateRow && gateRow.value
      ? kvUserStatusGate(gateRow.metadata || {})
      : { allowed: false, status_code: 0, error_code: "user_status", error_msg: "账号未激活" };
    if (gate.allowed !== true) {
      return jsonResponse({
        ok: false,
        error_code: "user_status",
        error_msg: gate.error_msg,
        status_code: gate.status_code,
      });
    }

    // 生成 session token（明文只此一次返回，库中只存 SHA-256）
    const sessionToken = randomBase64Url(32);
    const sessionTokenHash = await sha256Hex(sessionToken);
    const ttlMs = sessionTtlMs(env);

    // 写入侧归一：auth_sessions.user_key 一律存 canonical（uk:{HMAC}）。
    // 缺 HMAC_SECRET ⇒ fail-closed（500 + server_not_configured），绝不回落写明文。
    let storedUserKey;
    try {
      storedUserKey = await canonicalUserKey(env, String(cred.user_key));
    } catch (e) {
      return notConfiguredResponse(env, "passkey/authenticate/verify", e);
    }

    const result = await loginAtomic(d1, {
      ceremonyId,
      credentialId,
      storedSignCount: storedCounter,
      newSignCount: newCounter,
      backedUp: flags.bs,
      userVerified: flags.uv,
      userKey: storedUserKey,
      userUuid: cred.user_uuid ? String(cred.user_uuid) : "",
      sessionTokenHash,
      sessionTtlMs: ttlMs,
      mfaLevel: 1,
    });

    if (!(result.challengeConsumed && result.credentialUpdated && result.sessionInserted)) {
      return authFail(409, env, "concurrent"); // challenge 已消费 / signCount CAS 失败（并发回退）
    }

    // 通行密钥单通道：除 passkey 会话外，同时签发站点令牌 hz_auth，
    // 否则登录后站点接口（个人资料/运维）会因缺 hz_auth 而 401。
    // 超管必须带 mfa=true（requireAuth 对超管强制要求）。
    // best-effort：KV 读不到或签发失败都不影响 passkey 登录本身。
    const cookies = [];
    let typeMask = 0;
    let storedUsername = "";
    let storedEmail = "";
    let typeMeta = {};
    /**
     * body 出口的 userKey：**永远**投影 logical 形态（phone:<digits>）。
     * 盲化后 cred.user_key 可能是 storage 形态（uk:{HMAC}）⇒ 绝不过透
     * （客户端 applyDesktopLogin 会把它当手机号剥前缀 ⇒ 顶栏显示乱码 hash）。
     * 取不到 ⇒ 空串（客户端已有「已登录」兜底）。
     */
    let logicalKey = "";
    try {
      const kv = pickKvBinding(env);
      // 复用门禁那一次 KV 读（同一用户、同一记录），不额外读 KV。
      const row = gateRow || (kv ? await readKvUserByStorageKey(kv, env, String(cred.user_key)) : null);
      logicalKey = logicalKeyFromRow(row);
      const phone = phoneFromLogicalKey(logicalKey);
      if (row && row.value && phone) {
        const role = roleOf(row);
        typeMask = role.typeMask;
        typeMeta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
        storedUsername = row.value.name != null ? String(row.value.name) : "";
        storedEmail = row.value.email != null ? String(row.value.email) : "";
        const issued = await issueSiteAuthToken(env, phone, {
          tv: Number(row.value.tv || 0),
          isSuper: !!role.isSuper,
        });
        cookies.push(issued.cookie);
        // 半程凭证 600s 内不被消费：单通道登录成功后清掉，避免旧半程被跨会话复用
        cookies.push(buildClearMfaCookie());
      }
    } catch (authErr) {
      console.error("[authn/verify] issue site auth token failed:", authErr.message);
    }

    const resp = jsonResponse({
      ok: true,
      authMethod: "passkey",
      sessionToken, // 明文只此一次返回
      expiresAt: result.expiresAt,
      user: {
        userKey: logicalKey,
        userUuid: cred.user_uuid ? String(cred.user_uuid) : "",
        stored_username: storedUsername,
        stored_email: storedEmail,
        // 注意：本投影是**嵌套**形态（type 在 user_data.type），扫码 claim 是**平铺**形态（type 在顶层），
        // 两者并不同构；前端 applyDesktopLogin 已按 info.type != null ? info.type : info.user_data.type 兼容双形态。
        user_data: {
          type: typeMask,
          other_data: cred.user_uuid ? String(cred.user_uuid) : "",
          ...(typeMeta.superuser != null ? { superuser: typeMeta.superuser } : {}),
          ...(typeMeta.dbg_stf != null ? { dbg_stf: typeMeta.dbg_stf } : {}),
          ...(typeMeta.cnt_mgr != null ? { cnt_mgr: typeMeta.cnt_mgr } : {}),
          ...(typeMeta.cnt_stf != null ? { cnt_stf: typeMeta.cnt_stf } : {}),
          ...(typeMeta.cnt_dev != null ? { cnt_dev: typeMeta.cnt_dev } : {}),
          ...(typeMeta.cnt_unspec != null ? { cnt_unspec: typeMeta.cnt_unspec } : {}),
          ...(typeMeta.uA != null ? { uA: typeMeta.uA } : {}),
          ...(typeMeta.uB != null ? { uB: typeMeta.uB } : {}),
          ...(typeMeta.uC != null ? { uC: typeMeta.uC } : {}),
        },
      },
    }, 200);
    // 必须逐个 append：Headers/Response 结构体里传数组会被拼成一条逗号连起来的 Set-Cookie，
    // 浏览器只会当作单个 cookie 解析，导致后一个 cookie 丢失（对齐 wx-login-poll 的写法）。
    for (const c of cookies) resp.headers.append("Set-Cookie", c);
    return resp;
  } catch (e) {
    console.error("[passkey/authenticate/verify]", e);
    return authFail(401, env, "exception");
  }
}