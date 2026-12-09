/**
 * POST /api/passkey/qr/claim?sid=xxx
 * 桌面端在用户确认后取走一次性 sessionToken（明文只交付一次，服务端立即清空）。
 * 桌面拿到后必须 auth.setSessionCookie(token)，才是真会话；不允许只靠 user_key 假装登录。
 */

import { passkeyEnabled } from "../../../lib/passkey-config.js";
import { pickD1 } from "../../../lib/passkey-d1.js";
import { jsonResponse, methodNotAllowed, disabled, notConfigured, fail } from "../../../lib/passkey-resp.js";
import { rateLimit, clientBucketId } from "../../../lib/passkey-rate.js";
import { claimQrSession, isQrSessionId } from "../../../lib/passkey-qr.js";
import { readKvUserByStorageKey } from "../../../lib/kv-secure.js";
import { pickKvBinding } from "../../../lib/kv-binding.js";
import { roleOf } from "../../../lib/auth-roles.js";
import { issueSiteAuthToken, buildClearMfaCookie } from "../../../lib/auth-token.js";
import {
  logicalKeyFromRow,
  phoneFromLogicalKey,
} from "../../../lib/passkey-userkey.js";

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") return methodNotAllowed();
  if (!passkeyEnabled(env)) return disabled();

  const url = new URL(request.url);
  const sid = String(url.searchParams.get("sid") || "").trim();
  if (!isQrSessionId(sid)) return fail(409);

  const d1 = pickD1(env);
  if (!d1) return notConfigured();

  const ok = await rateLimit(env, "qr-claim:" + sid + ":" + clientBucketId(request), {
    limit: 20,
    windowMs: 60000,
  });
  if (!ok) return fail(429);

  try {
    const claimed = await claimQrSession(d1, sid);
    if (!claimed.ok) return fail(409);
    /** 拍板 D3：回带 metadata.type（九位掩码），桌面端通行密钥登录后九 FLAG 才正确 */
    let typeMask = 0;
    /**
     * 资料投影（拍板 D3=C1 最小口径）：名字/邮箱从**同一次** readKvUser 里取，
     * 不额外读 KV；读失败/无 row.value ⇒ 空串（客户端按 username||phone||"已登录" 回落手机号）。
     * 名字口径 value.name 与站点既有口径同源（check-user.js / wx-login-poll.js / verify.js）。
     */
    let storedUsername = "";
    let storedEmail = "";
    /**
     * body 出口的 userKey：**永远**投影 logical 形态（phone:<digits>）。
     * 盲化后 claimed.userKey 可能是 storage 形态（uk:{HMAC}）⇒ 绝不过透（客户端
     * applyDesktopLogin 会把它当手机号剥前缀 ⇒ 顶栏显示乱码 hash）。
     * 取不到 ⇒ 空串（客户端已有「已登录」兜底）。
     */
    let logicalKey = "";
    /**
     * 站点令牌 hz_auth + 半程凭证清理（best-effort，失败不影响 passkey 会话本身）。
     * 扫码登录是**单通道**：不签 hz_auth 的话，登录后站点接口（个人资料/用户管理/agent ocr·asr）
     * 会因缺 hz_auth 而 401（与本机 authenticate/verify.js 同款链）。
     */
    const cookies = [];
    try {
      const kv = pickKvBinding(env);
      if (kv && claimed.userKey) {
        // 双格式自适应：storage 形态（uk:）与 legacy 形态（phone:）都能读。
        const row = await readKvUserByStorageKey(kv, env, claimed.userKey);
        const meta = row && row.metadata ? row.metadata : {};
        if (row && row.value) {
          storedUsername = row.value.name != null ? String(row.value.name) : "";
          storedEmail = row.value.email != null ? String(row.value.email) : "";
        }
        // logical 形态来自 KV 行内的 logicalKey（盲化前是明文，盲化后仍能还原）。
        logicalKey = logicalKeyFromRow(row);
        const raw = String(
          meta.type != null && String(meta.type) !== ""
            ? meta.type
            : meta.uA != null
              ? meta.uA
              : ""
        ).trim();
        if (/^[01]+$/.test(raw)) {
          typeMask = parseInt(raw, 2) || 0;
        } else {
          typeMask = parseInt(raw, 10) || 0;
        }
        /**
         * 签发站点令牌：
         * - tv 必须与 KV 行里的 tv 逐字一致（requireAuth L230 的比对口径），
         *   这里只是**镜像** row.value.tv，不改任何 tv 规则；
         * - 超管必须带 mfa=true（issueSiteAuthToken 内部 mfa = !!isSuper；
         *   requireAuth L231 对超管强制要求）⇒ isSuper 判定与 requireAuth 同源（roleOf）；
         * - best-effort：签发失败不影响 passkey 会话本身（异常由下面的 catch 吞掉）。
         */
        const phone = phoneFromLogicalKey(logicalKey);
        if (row && row.value && phone) {
          const issued = await issueSiteAuthToken(env, phone, {
            tv: Number((row.value || {}).tv || 0),
            isSuper: !!roleOf(row).isSuper,
          });
          cookies.push(issued.cookie);
          // 半程凭证 600s 内不被消费：单通道登录成功后清掉，避免旧半程被跨会话复用
          cookies.push(buildClearMfaCookie());
        }
      }
    } catch (e) {
      console.warn("[passkey/qr/claim] profile/site-token lookup failed:", e);
    }
    const resp = jsonResponse({
      ok: true,
      sessionToken: claimed.sessionToken,
      user: {
        userKey: logicalKey,
        userUuid: claimed.userUuid,
        type: typeMask,
        stored_username: storedUsername,
        stored_email: storedEmail,
      },
    });
    // 必须逐个 append：Headers/Response 结构体里传数组会被拼成一条逗号连起来的 Set-Cookie，
    // 浏览器只会当作单个 cookie 解析，导致后一个 cookie 丢失（对齐 authenticate/verify.js L268-270）。
    for (const c of cookies) resp.headers.append("Set-Cookie", c);
    return resp;
  } catch (e) {
    console.error("[passkey/qr/claim]", e);
    return fail(503);
  }
}
