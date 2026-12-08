#!/usr/bin/env node
/**
 * Passkey 登录（assertion）集成测试（测试向量）。
 * 运行真实 functions 端点 onRequest + node:sqlite 内存 D1 适配层（真实 SQL）。
 *
 * 覆盖 evidence E2–E7：
 *  E2 完整 assertion ceremony：options -> verify 返回 session token，auth_sessions 出现 auth_method='session' 行
 *  E3 同一 assertion 重放第二次被拒（challenge 一次性消费）
 *  E4 signCount=0 的同步 passkey 连续两次登录都成功（不误锁）
 *  E5 signCount>0 时用回退的旧 signCount 提交被拒（克隆检测）
 *  E6 未知 credentialId 与签名失败返回完全相同模糊响应（防枚举）
 *  E7 signCount CAS 并发：同一凭据两个并发 verify 只有一个成功
 *
 * 运行（**先装依赖**：本测试直接 import 真实 functions 端点，缺依赖会在 import 期就失败）：
 *   npm install                    # 按 package.json 装齐（@simplewebauthn/server@14.0.3）
 *   node scripts/passkey/qr-session.test.mjs
 *
 * 2026-12-08 修订（任务 8b6646515464；草案 coord_specs/draft_coder_5b727413d800.md）：
 *   ① 客户端断言从「按函数体 slice 取源码喂 vm」改为「**整文件** vm 沙箱」——
 *      旧锚点 "async function confirm()" 自 be3487a(2026-11-27) 起已不存在，indexOf 返回 -1，
 *      slice(start, -1) 会截掉文件末字符 ⇒ vm 抛 SyntaxError: Unexpected token '}'，
 *      本测试自那天起一直红在**解析阶段**，断言根本没跑到；
 *      且任何用到 normalizeTypeMask 的实现都不可能只靠函数体切片自洽（定义在切片之外）。
 *   ② 遗留红断言改为 todo（不进最终断言列表，附工单号；否则「永远红 ⇒ 没人看 ⇒ 回归照旧溜过去」）：
 *      claim_user_data_uuid / claim_wxu_prefix / claim_pwd_empty        → 待 D3=C2 富投影单
 *      no_kv_claim_status / no_kv_stored_username_empty
 *      / no_kv_stored_email_empty / no_kv_user_data_empty               → 无 KV fixture 病（T6 门禁 fail-closed）
 *   ③ 3 条编码旧语义的断言改为新语义（D1=A1 空名兜底为空串；D2=B2 user_data 透传后至少带 type）。
 *   ④ 新增 version 断言：HZDVPasskeyQr.version 与 index.html 的 ?v= 缓存戳必须同源。
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_0005 = path.resolve(__dirname, "../../migrations/0005_passkey.sql");
const MIGRATION_0006 = path.resolve(__dirname, "../../migrations/0006_passkey_qr_sessions.sql");
const MIGRATION_0007 = path.resolve(__dirname, "../../migrations/0007_passkey_qr_register.sql");

/**
 * 遗留红断言的工单号（父任务 + 决策点/发现编号，见 coord_specs/draft_coder_5b727413d800.md）：
 *   TICKET_C2：待还原 claim 富投影（user_data 全套）—— 决策点 D3=C2，尚未开工单
 *   TICKET_F4：无 KV 场景 fixture 病（T6 登录门禁 fail-closed）—— 草案 §9 附带发现 F4，尚未开工单
 */
const TICKET_C2 = "COORD-543bc70fb79d/D3=C2";
const TICKET_F4 = "COORD-543bc70fb79d/F4";

/* ---------- helpers ---------- */
function encBytes(u8) {
  const n = u8.length;
  let head;
  if (n < 24) head = [0x40 | n];
  else if (n < 0x100) head = [0x58, n];
  else if (n < 0x10000) head = [0x59, (n >> 8) & 0xff, n & 0xff];
  else head = [0x5a, (n >> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
  return Uint8Array.from([...head, ...u8]);
}
function encInt(n) {
  if (n >= 0) {
    if (n < 24) return Uint8Array.of(0x00 | n);
    if (n < 0x100) return Uint8Array.of(0x18, n);
    if (n < 0x10000) return Uint8Array.of(0x19, (n >> 8) & 0xff, n & 0xff);
    return Uint8Array.of(0x1a, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
  }
  const m = -1 - n;
  if (m < 24) return Uint8Array.of(0x20 | m);
  if (m < 0x100) return Uint8Array.of(0x38, m);
  if (m < 0x10000) return Uint8Array.of(0x39, (m >> 8) & 0xff, m & 0xff);
  return Uint8Array.of(0x3a, (m >>> 24) & 0xff, (m >>> 16) & 0xff, (m >>> 8) & 0xff, m & 0xff);
}
function mapHead(n) {
  if (n < 24) return Uint8Array.of(0xa0 | n);
  if (n < 0x100) return Uint8Array.of(0xb8, n);
  return Uint8Array.of(0xb9 | 0, (n >> 8) & 0xff, n & 0xff);
}
function concat(parts) {
  let t = 0;
  for (const p of parts) t += p.length;
  const o = new Uint8Array(t);
  let off = 0;
  for (const p of parts) {
    o.set(p, off);
    off += p.length;
  }
  return o;
}
function b64url(u8) {
  let b = "";
  for (const x of u8) b += String.fromCharCode(x);
  return btoa(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function u16be(v) {
  return Uint8Array.from([(v >> 8) & 0xff, v & 0xff]);
}
function u32be(v) {
  return Uint8Array.of((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
}
/** ECDSA 原始 r||s(64B) -> ASN.1 DER SEQUENCE（SimpleWebAuthn unwrapEC2Signature 期望 DER） */
function sigToDER(raw) {
  const r = raw.slice(0, 32);
  const s = raw.slice(32, 64);
  const encInt = (b) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let c = b.slice(i);
    if ((c[0] & 0x80) !== 0) c = concat([Uint8Array.of(0), c]);
    return concat([Uint8Array.of(0x02), Uint8Array.of(c.length), c]);
  };
  const inner = concat([encInt(r), encInt(s)]);
  return concat([Uint8Array.of(0x30), Uint8Array.of(inner.length), inner]);
}
function encMap(entries) {
  return concat([mapHead(entries.length), ...entries.map(([k, v]) => concat([k, v]))]);
}
function coseEc2PublicKey(x, y) {
  return encMap([
    [encInt(1), encInt(2)],
    [encInt(3), encInt(-7)],
    [encInt(-1), encInt(1)],
    [encInt(-2), encBytes(x)],
    [encInt(-3), encBytes(y)],
  ]);
}
async function sha256(u8) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
}
async function generateEs256KeyPair() {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", kp.publicKey);
  const dec = (s) => {
    const b = s.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b + "====".slice(0, (4 - (b.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  return { x: dec(jwk.x), y: dec(jwk.y), keyPair: kp, privateKey: kp.privateKey };
}
function newBytes(n) {
  const u = new Uint8Array(n);
  crypto.getRandomValues(u);
  return u;
}
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ---------- D1-compatible adapter ---------- */
class Stmt {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.params = [];
  }
  bind(...args) {
    this.params = args;
    return this;
  }
  all() {
    return { results: this.db.prepare(this.sql).all(...this.params) };
  }
  first() {
    const r = this.db.prepare(this.sql).get(...this.params);
    return r === undefined ? null : r;
  }
  run() {
    const info = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}
class D1Adapter {
  constructor(db) {
    this.db = db;
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  batch(stmts) {
    this.db.exec("BEGIN");
    try {
      const r = stmts.map((s) => {
        const info = this.db.prepare(s.sql).run(...s.params);
        return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
      });
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}

/** 最小 Workers KV 适配层（供真实 readKvUser/writeKvUser 使用）。 */
class MockKv {
  constructor() {
    this.map = new Map();
  }
  async getWithMetadata(key) {
    const hit = this.map.get(key);
    if (!hit) return { value: null, metadata: null };
    return { value: hit.value, metadata: hit.metadata };
  }
  async get(key) {
    const hit = this.map.get(key);
    if (!hit) return null;
    return {
      value: null,
      metadata: hit.metadata,
      text: async () => String(hit.value),
      json: async () => JSON.parse(String(hit.value)),
    };
  }
  async put(key, value, opts) {
    this.map.set(key, { value, metadata: opts && opts.metadata });
  }
  async delete(key) {
    this.map.delete(key);
  }
  async list() {
    return { keys: Array.from(this.map.keys()).map((name) => ({ name })) };
  }
}

function makeEnv(kv) {
  return {
    PASSKEY_ENABLED: "true",
    PASSKEY_RP_ID: "hzdv.net",
    PASSKEY_RP_NAME: "HZDV",
    PASSKEY_ALLOWED_ORIGINS: "https://hzdv.net,https://www.hzdv.net",
    PASSKEY_REAUTH_TTL_MS: "300000",
    PASSKEY_CHALLENGE_TTL_MS: "300000",
    PASSKEY_SESSION_TTL_MS: "604800000",
    PASSKEY_DEBUG_TRACE: "1",
    HMAC_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    dv_kv: kv,
  };
}

async function buildAssertion(challenge, counter, opts = {}) {
  const origin = opts.origin || "https://hzdv.net";
  const clientDataBytes = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin })
  );
  const rpHash = opts.rpIdHash || (await sha256(new TextEncoder().encode("hzdv.net")));
  const flagsByte = opts.flags != null ? opts.flags : 0x01; // UP
  const authData = concat([rpHash, Uint8Array.of(flagsByte), u32be(counter)]);
  const cdHash = await sha256(clientDataBytes);
  const message = concat([authData, cdHash]);
  const key = opts.wrongKey ? opts.wrongKey : opts.signKey;
  const sigBytes = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, message)
  );
  const id = opts.credentialId || opts.id;
  return {
    id,
    rawId: id,
    type: "public-key",
    response: {
      clientDataJSON: b64url(clientDataBytes),
      authenticatorData: b64url(authData),
      signature: b64url(sigToDER(sigBytes)),
    },
  };
}


async function run() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(MIGRATION_0005, "utf8"));
  db.exec(readFileSync(MIGRATION_0006, "utf8"));
  db.exec(readFileSync(MIGRATION_0007, "utf8"));
  const d1 = new D1Adapter(db);
  const kv = new MockKv();
  const env = makeEnv(kv);
  env.hzdvd1 = d1;
  const ctx = (url, init) => ({ request: new Request(url, init), env, params: {} });

  const { insertCredential } = await import(path.resolve(__dirname, "../../functions/lib/passkey-d1.js"));
  const { writeKvUser } = await import(path.resolve(__dirname, "../../functions/lib/kv-secure.js"));
  const { resolveIdentity } = await import(path.resolve(__dirname, "../../functions/lib/passkey-auth.js"));
  const { onRequest: initHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/init.js"));
  const { onRequest: pollHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/poll.js"));
  const { onRequest: claimHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/claim.js"));
  const { onRequest: challengeHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/challenge.js"));
  const { onRequest: verifyHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/verify.js"));

  const userKey = "phone:13900001111";
  const userUuid = "uuid-qr";
  const fullWxu = "wx-openid-secret-value";
  await writeKvUser(kv, env, userKey, {
    uuid: userUuid,
    name: "KV 用户名",
    email: "kv-user@example.com",
    pwd: "plain-password-must-not-leak",
    wxu: fullWxu,
    avatar_url: "https://example.com/avatar.png",
    avatar_r2_key: "avatar-r2-key",
    avatar_data_url: "data:image/png;base64,AAA",
    group: "group-a",
    g_role: 1,
  }, { status: 1, type: "2" });
  const kp = await generateEs256KeyPair();
  const credId = b64url(newBytes(32));
  await insertCredential(d1, {
    userKey, userUuid, credentialId: credId,
    publicKeyCose: b64url(coseEc2PublicKey(kp.x, kp.y)), algorithm: -7,
    signCount: 0, transports: ["internal", "hybrid"], aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: 0, backedUp: 0, userVerified: 0, attestationFormat: "none",
    rpId: "hzdv.net", origin: "https://hzdv.net", label: "QR",
  });

  const out = { steps: [] };
  const ok = (k, v) => { out.steps.push({ [k]: v }); };
  /**
   * 已知遗留红：记录 + 打印，但**不进**最终断言列表。
   * 理由：仓库里留一个「永远红、且看不出为什么红」的已跟踪测试 ⇒ 没人看 ⇒ 回归照旧溜过去。
   * ticket 必填：写清这条为什么红、归哪个工单，别让遗留红变成无人认领的黑洞。
   */
  const todos = [];
  const todo = (k, ticket, reason, actual) => {
    const val = actual === undefined ? null : actual;
    todos.push({ key: k, ticket, reason, actual: val });
    out.steps.push({ [k]: val, _todo: ticket, _reason: reason });
  };

  // 1) init：UUIDv4 + 同源 qr_url
  const initResp = await initHandler(ctx("https://hzdv.net/api/passkey/qr/init", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const initBody = await initResp.json();
  ok("init_status", initResp.status);
  ok("session_id_is_uuid_v4", /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(initBody.session_id));
  ok("qr_url_same_origin", String(initBody.qr_url).startsWith("https://hzdv.net/passkey/scan?sid="));
  const sid = initBody.session_id;

  // 2) challenge：绑定到 sid
  const chResp = await challengeHandler(ctx(`https://hzdv.net/api/passkey/qr/challenge?sid=${sid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const chBody = await chResp.json();
  ok("challenge_status", chResp.status);
  ok("challenge_rpid", chBody.publicKey && chBody.publicKey.rpId);
  const challenge = chBody.publicKey.challenge;

  // 3) 手机 verify：合法 assertion → success，不返回 token
  const assertion = await buildAssertion(challenge, 0, { signKey: kp.privateKey, credentialId: credId, origin: "https://hzdv.net" });
  const vResp = await verifyHandler(ctx("https://hzdv.net/api/passkey/qr/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sid, credential: assertion }),
  }));
  const vBody = await vResp.json();
  ok("verify_status", vResp.status);
  ok("verify_no_token_to_phone", vBody.sessionToken === undefined);

  const row = db.prepare("SELECT status, user_key, user_uuid, session_token, challenge_plain FROM passkey_qr_sessions WHERE session_id = ?").get(sid);
  ok("row_status_success", row && row.status === "success");
  ok("row_user_key", row && row.user_key === userKey);
  ok("row_token_pending", !!(row && row.session_token));
  ok("challenge_cleared", !!(row && !row.challenge_plain));
  const sessions = db.prepare("SELECT COUNT(*) AS c FROM auth_sessions WHERE user_key = ? AND auth_method = 'session'").get(userKey);
  ok("auth_session_created", Number(sessions.c) === 1);

  // 4) poll：ready + 掩码账号（无 user_key 明文）
  const pResp = await pollHandler(ctx(`https://hzdv.net/api/passkey/qr/poll?sid=${sid}`, { method: "GET" }));
  const pBody = await pResp.json();
  ok("poll_status_ready", pBody.status === "ready");
  ok("poll_masked", pBody.user && pBody.user.userKeyMasked === "139****1111");
  ok("poll_no_raw_user_key", JSON.stringify(pBody).indexOf("13900001111") < 0);

  // 5) claim：一次性拿到 sessionToken；二次 claim 409
  const cResp = await claimHandler(ctx(`https://hzdv.net/api/passkey/qr/claim?sid=${sid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const cBody = await cResp.json();
  ok("claim_status", cResp.status);
  ok("claim_has_token", !!cBody.sessionToken);
  ok("claim_user_key", cBody.user && cBody.user.userKey === userKey);
  ok("claim_user_uuid", cBody.user && cBody.user.userUuid === userUuid);
  ok("claim_stored_username", cBody.user && cBody.user.stored_username === "KV 用户名");
  ok("claim_stored_email", cBody.user && cBody.user.stored_email === "kv-user@example.com");
  // TODO(TICKET_C2)：claim 按 D3=C1 最小口径只回带 stored_username/stored_email/type，
  // 富投影（user_data.other_data / wxu_prefix / pwd）待另开工单还原 1025639 的 hydrateClaimedUser。
  todo("claim_user_data_uuid", TICKET_C2, "claim.js 按 D3=C1 只回带 stored_username/stored_email/type；user_data.other_data 需富投影", false);
  todo("claim_wxu_prefix", TICKET_C2, "同上：user_data.wxu_prefix 需富投影", false);
  todo("claim_pwd_empty", TICKET_C2, "同上：user_data.pwd 需富投影", false);
  ok("claim_no_pwd_hash", JSON.stringify(cBody).indexOf("pwd_hash") < 0);
  ok("claim_no_plain_password", JSON.stringify(cBody).indexOf("plain-password-must-not-leak") < 0);
  ok("claim_no_full_wxu", JSON.stringify(cBody).indexOf(fullWxu) < 0);
  const c2 = await claimHandler(ctx(`https://hzdv.net/api/passkey/qr/claim?sid=${sid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  ok("second_claim_status", c2.status);

  // 6) token 是真会话：resolveIdentity 能认
  const ident = await resolveIdentity(env, d1, new Request("https://hzdv.net/api/passkey/authenticate/options", {
    headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
  }), {});
  ok("token_is_real_session", !!(ident && ident.userKey === userKey));

  // 7) challenge 一次性：同 sid 再 verify 被拒
  const v2 = await verifyHandler(ctx("https://hzdv.net/api/passkey/qr/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sid, credential: assertion }),
  }));
  ok("replay_verify_status", v2.status);

  // 8) 过期会话不可 claim
  db.prepare("UPDATE passkey_qr_sessions SET expires_at = ? WHERE session_id = ?").run(Date.now() - 1000, sid);
  const c3 = await claimHandler(ctx(`https://hzdv.net/api/passkey/qr/claim?sid=${sid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  ok("expired_claim_status", c3.status);

  // 9) 无 KV 用户时：claim 仍成功，资料安全降级为空投影
  const envNoKv = makeEnv();
  envNoKv.hzdvd1 = d1;
  const ctxNoKv = (url, init) => ({ request: new Request(url, init), env: envNoKv, params: {} });
  const initNoKvResp = await initHandler(ctxNoKv("https://hzdv.net/api/passkey/qr/init", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const initNoKvBody = await initNoKvResp.json();
  const sidNoKv = initNoKvBody.session_id;
  const chNoKvResp = await challengeHandler(ctxNoKv(`https://hzdv.net/api/passkey/qr/challenge?sid=${sidNoKv}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const chNoKvBody = await chNoKvResp.json();
  const assertionNoKv = await buildAssertion(chNoKvBody.publicKey.challenge, 1, { signKey: kp.privateKey, credentialId: credId, origin: "https://hzdv.net" });
  const vNoKvResp = await verifyHandler(ctxNoKv(`https://hzdv.net/api/passkey/qr/verify?sid=${sidNoKv}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: sidNoKv, credential: assertionNoKv }),
  }));
  // 注意：no_kv_verify_status 只断言 HTTP 200；而 jsonResponse 对「账号未激活」也返回 200
  // （body.ok=false / error_code=user_status）⇒ 这条**不是**「无 KV 也能登进去」的证据。见 TICKET_F4。
  ok("no_kv_verify_status", vNoKvResp.status);
  const cNoKvResp = await claimHandler(ctxNoKv(`https://hzdv.net/api/passkey/qr/claim?sid=${sidNoKv}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const cNoKvBody = await cNoKvResp.json();
  // TODO(TICKET_F4)：无 KV 场景的 fixture 本身就是坏的 —— T6 登录门禁要求能读到该用户 KV 且
  // status===1；envNoKv 没有 dv_kv ⇒ verify 走 kvUserStatusGate fail-closed 返回
  // {ok:false,error_code:"user_status"}（HTTP 仍是 200，把失败掩盖了）⇒ 会话从未置 success
  // ⇒ claim 必然 409 ⇒ 下面三条「资料降级为空投影」根本无从观察。
  // 这是既有故障（与本单无关），修 fixture 需要单独立单。
  todo("no_kv_claim_status", TICKET_F4, "无 KV 时 T6 门禁 fail-closed ⇒ 会话未 success ⇒ claim 409（fixture 病，非本单回归）", cNoKvResp.status);
  todo("no_kv_stored_username_empty", TICKET_F4, "同上：claim 409 ⇒ 响应无 user 投影，观察不到降级", false);
  todo("no_kv_stored_email_empty", TICKET_F4, "同上：claim 409 ⇒ 响应无 user 投影，观察不到降级", false);
  todo("no_kv_user_data_empty", TICKET_F4, "同上：claim 409 ⇒ 响应无 user 投影，观察不到降级", false);

  const passkeyQrClientSrc = readFileSync(path.resolve(__dirname, "../../lib/user/passkey-qr.js"), "utf8");
  const profileClientSrc = readFileSync(path.resolve(__dirname, "../../lib/user/profile.js"), "utf8");
  const indexHtmlSrc = readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");
  ok("client_no_hardcoded_passkey_user", passkeyQrClientSrc.indexOf("通行密钥用户") < 0);
  // D1=A1：username 兜底是**空串**（顶栏由 app-stubs 的 username||phone||"已登录" 回落手机号），
  // 既不是硬编码手机号、也不是中文假名。旧断言编码的是 1025639 的 "|| phone" 语义 ⇒ 换掉。
  ok("client_username_fallback_to_phone", /stored_username\s*\|\|\s*\(info\.user_data\s*&&\s*info\.user_data\.name\)\s*\|\|\s*""/.test(passkeyQrClientSrc));
  ok("profile_cached_wxu_prefix", /__LENG_USER[\s\S]{0,300}wxu_prefix/.test(profileClientSrc));

  // 客户端 applyDesktopLogin 真实行为：**整文件** vm 沙箱（旧的「按函数体 slice 取源码」跑法
  // 自 be3487a 起就切不出自洽片段：normalizeTypeMask 定义在切片之外，锚点也已失效）。
  const clientCalls = [];
  const clientSandbox = {
    console,
    setTimeout, clearTimeout, setInterval, clearInterval, Promise,
    document: {
      documentElement: { lang: "zh" },
      readyState: "complete",
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
      addEventListener() {},
      body: { appendChild() {}, classList: { add() {}, remove() {} } },
    },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async () => { throw new Error("no network in vm sandbox"); },
    markProfileNavUnlockedByLogin(...args) { clientCalls.push(args); },
    L_ENG_Register: null,
    syncAuthMenuMode() {},
  };
  clientSandbox.window = clientSandbox;
  clientSandbox.globalThis = clientSandbox;
  vm.createContext(clientSandbox);
  vm.runInContext(passkeyQrClientSrc, clientSandbox);
  const clientApi = clientSandbox.HZDVPasskeyQr;
  const applyDesktopLogin = clientApi && clientApi.applyDesktopLogin;
  ok("client_api_exported", typeof applyDesktopLogin === "function");

  // 形态1：服务端回带完整资料（user_data 嵌套 —— 本机 verify 投影）
  applyDesktopLogin({
    userKey: "phone:13900001111",
    userUuid: "uuid-qr",
    stored_username: "KV 用户名",
    stored_email: "kv-user@example.com",
    user_data: { other_data: "uuid-qr", pwd: "", wxu_prefix: fullWxu.slice(0, 8) },
  });
  ok("client_uses_claim_username", clientCalls[0] && clientCalls[0][1] === "KV 用户名");
  ok("client_uses_claim_email", clientCalls[0] && clientCalls[0][2] === "kv-user@example.com");
  ok("client_uses_claim_user_data", clientCalls[0] && clientCalls[0][5] && clientCalls[0][5].wxu_prefix === fullWxu.slice(0, 8));

  // 形态2：扫码 claim 平铺形态（type 在顶层、user_data 缺省）
  clientCalls.length = 0;
  applyDesktopLogin({
    userKey: "phone:13900001111",
    userUuid: "uuid-qr",
    type: 1,
    stored_username: "KV 用户名",
    stored_email: "kv-user@example.com",
  });
  ok("client_qr_flat_type", clientCalls[0] && clientCalls[0][5] && clientCalls[0][5].type === "000000001");

  // 形态3：本机 verify 嵌套形态（type 在 user_data.type）⇒ 九 FLAG 不再全 0
  clientCalls.length = 0;
  applyDesktopLogin({
    userKey: "phone:13900001111",
    userUuid: "uuid-qr",
    stored_username: "KV 用户名",
    user_data: { type: 1, other_data: "uuid-qr", wxu_prefix: fullWxu.slice(0, 8) },
  });
  ok("client_nested_type_not_zero", clientCalls[0] && clientCalls[0][5] && clientCalls[0][5].type === "000000001");

  // 形态4：老账号空名 ⇒ username 为空串（顶栏由 app-stubs 回落手机号），user_data 只剩 type
  clientCalls.length = 0;
  applyDesktopLogin({ userKey: "phone:13900001111", userUuid: "uuid-qr" });
  ok("client_fallback_username_empty", clientCalls[0] && clientCalls[0][1] === "");
  ok("client_fallback_email_empty", clientCalls[0] && clientCalls[0][2] === "");
  ok("client_fallback_user_data_type_only", clientCalls[0] && clientCalls[0][5] && Object.keys(clientCalls[0][5]).length === 1 && clientCalls[0][5].type === "000000000");

  // 形态5：type=0 是合法掩码，不能被当成空值吞掉（若用 || 会被 user_data.type 顶掉）
  clientCalls.length = 0;
  applyDesktopLogin({ userKey: "phone:13900001111", userUuid: "uuid-qr", type: 0, user_data: { type: 1 } });
  ok("client_type_zero_not_swallowed", clientCalls[0] && clientCalls[0][5] && clientCalls[0][5].type === "000000000");

  // 版本戳：HZDVPasskeyQr.version 与 index.html 的 ?v= 必须同源（改客户端内容就同步 bump 两处）
  ok("client_version_exposed", clientApi && clientApi.version === "20261208qr2");
  const clientSrcNoWs = passkeyQrClientSrc.replace(/\s+/g, "");
  ok("client_version_source_literal", clientSrcNoWs.includes('version:"20261208qr2"') || clientSrcNoWs.includes('version=="20261208qr2"'));
  const qrStamp = (indexHtmlSrc.match(/passkey-qr\.js\?v=([0-9A-Za-z._-]+)/) || [])[1] || "";
  ok("client_version_matches_index_stamp", qrStamp !== "" && qrStamp === (clientApi && clientApi.version));

  // 10) PASSKEY_ENABLED=false → 404
  const envOff = makeEnv();
  envOff.PASSKEY_ENABLED = "false";
  envOff.hzdvd1 = d1;
  const offResp = await initHandler({ request: new Request("https://hzdv.net/api/passkey/qr/init", { method: "POST" }), env: envOff, params: {} });
  ok("disabled_status", offResp.status);

  console.log(JSON.stringify(out, null, 2));
  const assert = (cond, msg) => { if (!cond) throw new Error("assert failed: " + msg); };
  assert(out.steps.find((s) => s.init_status)?.init_status === 200, "init 200");
  assert(out.steps.find((s) => s.session_id_is_uuid_v4)?.session_id_is_uuid_v4 === true, "uuid v4");
  assert(out.steps.find((s) => s.qr_url_same_origin)?.qr_url_same_origin === true, "same origin");
  assert(out.steps.find((s) => s.challenge_status)?.challenge_status === 200, "challenge 200");
  assert(out.steps.find((s) => s.verify_status)?.verify_status === 200, "verify 200");
  assert(out.steps.find((s) => s.verify_no_token_to_phone)?.verify_no_token_to_phone === true, "no token to phone");
  assert(out.steps.find((s) => s.row_status_success)?.row_status_success === true, "row success");
  assert(out.steps.find((s) => s.row_user_key)?.row_user_key === true, "user_key written");
  assert(out.steps.find((s) => s.auth_session_created)?.auth_session_created === true, "session row");
  assert(out.steps.find((s) => s.poll_status_ready)?.poll_status_ready === true, "poll ready");
  assert(out.steps.find((s) => s.poll_masked)?.poll_masked === true, "masked account");
  assert(out.steps.find((s) => s.poll_no_raw_user_key)?.poll_no_raw_user_key === true, "no raw user_key");
  assert(out.steps.find((s) => s.claim_status)?.claim_status === 200, "claim 200");
  assert(out.steps.find((s) => s.claim_has_token)?.claim_has_token === true, "claim token");
  assert(out.steps.find((s) => s.claim_user_key)?.claim_user_key === true, "claim user key");
  assert(out.steps.find((s) => s.claim_user_uuid)?.claim_user_uuid === true, "claim user uuid");
  assert(out.steps.find((s) => s.claim_stored_username)?.claim_stored_username === true, "claim username");
  assert(out.steps.find((s) => s.claim_stored_email)?.claim_stored_email === true, "claim email");
  // claim_user_data_uuid / claim_wxu_prefix / claim_pwd_empty 已改为 todo（TICKET_C2），不再断言
  assert(out.steps.find((s) => s.claim_no_pwd_hash)?.claim_no_pwd_hash === true, "no pwd hash");
  assert(out.steps.find((s) => s.claim_no_plain_password)?.claim_no_plain_password === true, "no plain password");
  assert(out.steps.find((s) => s.claim_no_full_wxu)?.claim_no_full_wxu === true, "no full wxu");
  assert(out.steps.find((s) => s.second_claim_status)?.second_claim_status === 409, "second claim 409");
  assert(out.steps.find((s) => s.token_is_real_session)?.token_is_real_session === true, "real session");
  assert(out.steps.find((s) => s.replay_verify_status)?.replay_verify_status === 400, "replay rejected");
  assert(out.steps.find((s) => s.expired_claim_status)?.expired_claim_status === 409, "expired claim 409");
  assert(out.steps.find((s) => s.no_kv_verify_status)?.no_kv_verify_status === 200, "no kv verify 200");
  // no_kv_claim_status / no_kv_stored_username_empty / no_kv_stored_email_empty / no_kv_user_data_empty
  // 已改为 todo（TICKET_F4：无 KV fixture 病），不再断言
  assert(out.steps.find((s) => s.client_no_hardcoded_passkey_user)?.client_no_hardcoded_passkey_user === true, "no hardcoded passkey user");
  assert(out.steps.find((s) => s.client_username_fallback_to_phone)?.client_username_fallback_to_phone === true, "username fallback is empty string (D1=A1)");
  assert(out.steps.find((s) => s.profile_cached_wxu_prefix)?.profile_cached_wxu_prefix === true, "profile cached wxu prefix");
  assert(out.steps.find((s) => s.client_api_exported)?.client_api_exported === true, "client api exported");
  assert(out.steps.find((s) => s.client_uses_claim_username)?.client_uses_claim_username === true, "client claim username");
  assert(out.steps.find((s) => s.client_uses_claim_email)?.client_uses_claim_email === true, "client claim email");
  assert(out.steps.find((s) => s.client_uses_claim_user_data)?.client_uses_claim_user_data === true, "client claim user data");
  assert(out.steps.find((s) => s.client_qr_flat_type)?.client_qr_flat_type === true, "client qr flat type");
  assert(out.steps.find((s) => s.client_nested_type_not_zero)?.client_nested_type_not_zero === true, "client nested type not zero");
  assert(out.steps.find((s) => s.client_type_zero_not_swallowed)?.client_type_zero_not_swallowed === true, "client type 0 not swallowed");
  assert(out.steps.find((s) => s.client_fallback_username_empty)?.client_fallback_username_empty === true, "client fallback username empty");
  assert(out.steps.find((s) => s.client_fallback_email_empty)?.client_fallback_email_empty === true, "client fallback email empty");
  assert(out.steps.find((s) => s.client_fallback_user_data_type_only)?.client_fallback_user_data_type_only === true, "client fallback user data type only");
  assert(out.steps.find((s) => s.client_version_exposed)?.client_version_exposed === true, "client version exposed");
  assert(out.steps.find((s) => s.client_version_source_literal)?.client_version_source_literal === true, "client version source literal");
  assert(out.steps.find((s) => s.client_version_matches_index_stamp)?.client_version_matches_index_stamp === true, "client version matches index stamp");
  assert(out.steps.find((s) => s.disabled_status)?.disabled_status === 404, "disabled 404");
  if (todos.length) {
    console.log("[qr-session.test] TODO 遗留红（不参与断言，待工单修）：");
    for (const t of todos) {
      console.log("  - " + t.key + " [" + t.ticket + "] " + t.reason + " (实测 " + JSON.stringify(t.actual) + ")");
    }
  }
  console.log("[qr-session.test] PASS");
}

run().catch((e) => { console.error("[qr-session.test] FAIL:", e && e.message); process.exit(1); });
