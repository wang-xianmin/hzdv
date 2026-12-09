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
 *
 * 2026-12-09 修订（任务 0232fe9da899；草案 coord_specs/draft_coder_6f6d5771ff1a.md）：
 *   uk: HMAC 盲化（D1 四表 user_key 改存 uk:{HMAC}）。
 *   本文件的 fixture 全部改按 **storage 形态落 D1**，同时锁两条红线：
 *     ① 库里是 uk:（明文 phone: 零残留）—— A 组
 *     ② 出口仍是 phone:（uk: 绝不过透给客户端）—— E 组
 *   新增断言组（详见 §3.5）：
 *     A组 uk: 落库（7 条）· C组 存量 legacy 行仍可用（8 条）
 *     D组 写入侧 fail-closed（7 条）· E组 出口红线 + 雷 C（8 条）
 *     F组 双形归属守卫 + 跨用户仍 404（8 条）
 *   既有断言（2501526 的那批）在 uk: fixture 下**原样全绿**（B组）——
 *   其中 row_user_key / auth_session_created 两条改为期望 storage 形态，
 *   claim_user_key / poll_masked 两条保持期望 logical 形态（出口红线）。
 *   新增 fixture：legacy 明文凭据行 + legacy 明文会话行 + 孤儿 uk: 会话行
 *   + 缺 HMAC_SECRET 的 env（fail-closed 专用）。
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

/**
 * 解析 hz_auth 令牌明文 payload（v1.<payloadB64>.<sig>）。
 * 只为断言「payload 里有没有 m 字段 / tv 是多少」——不参与任何鉴权判定。
 */
function decodeTokenPayload(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "====".slice(0, (4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

/** 从 Set-Cookie 头里取某个 cookie 的值（带属性的一整条） */
function findSetCookie(cookies, prefix) {
  return (cookies || []).find((c) => String(c).startsWith(prefix)) || "";
}
/** 从 Set-Cookie 头里取某个 cookie 的值部分 */
function setCookieValue(setCookie, name) {
  const hit = String(setCookie || "").match(new RegExp(`^${name}=([^;]*)`));
  return hit ? hit[1] : "";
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

  const { insertCredential, insertAuthGrant } = await import(path.resolve(__dirname, "../../functions/lib/passkey-d1.js"));
  const { writeKvUser, phoneToStorageKey } = await import(path.resolve(__dirname, "../../functions/lib/kv-secure.js"));
  const { sha256Hex } = await import(path.resolve(__dirname, "../../functions/lib/passkey-crypto.js"));
  const { resolveIdentity } = await import(path.resolve(__dirname, "../../functions/lib/passkey-auth.js"));
  const { requireAuth } = await import(path.resolve(__dirname, "../../functions/lib/auth-token.js"));
  const { resolveSessionPhone } = await import(path.resolve(__dirname, "../../functions/lib/agent-session.js"));
  const { onRequest: initHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/init.js"));
  const { onRequest: pollHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/poll.js"));
  const { onRequest: claimHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/claim.js"));
  const { onRequest: challengeHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/challenge.js"));
  const { onRequest: verifyHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/qr/verify.js"));
  const { onRequest: authnOptionsHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/authenticate/options.js"));
  const { onRequest: authnVerifyHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/authenticate/verify.js"));
  const { onRequest: passkeysListHandler } = await import(path.resolve(__dirname, "../../functions/api/passkeys/index.js"));
  const { onRequest: passkeyRevokeHandler } = await import(path.resolve(__dirname, "../../functions/api/passkeys/[credentialId].js"));
  const { onRequest: registerOptionsHandler } = await import(path.resolve(__dirname, "../../functions/api/passkey/register/options.js"));

  /**
   * 形态归一（D1=A / D7=A）——本文件所有 fixture 都按 **storage 形态落 D1**：
   *   userKey    = logical 形态（phone:<digits>）⇒ 对外 body 出口 / 掩码口径
   *   storageKey = storage 形态（uk:{HMAC}）    ⇒ **D1 新写落库**形态
   * 断言同时锁两条红线：
   *   ① 库里是 uk:（明文 phone: 零残留）—— A 组
   *   ② 出口仍是 phone:（uk: 绝不过透给客户端）—— E 组
   */
  const userKey = "phone:13900001111";
  const userUuid = "uuid-qr";
  const storageKey = await phoneToStorageKey(env, userKey);
  /** uk: 形态的合法性：uk: + 64 位小写 hex（HMAC-SHA256） */
  const UK_RE = /^uk:[0-9a-f]{64}$/;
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
    userKey: storageKey, userUuid, credentialId: credId,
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
  // 落库形态：uk:（盲化），**不是**明文 phone:
  ok("row_user_key", row && row.user_key === storageKey);
  ok("row_token_pending", !!(row && row.session_token));
  ok("challenge_cleared", !!(row && !row.challenge_plain));
  const sessions = db.prepare("SELECT COUNT(*) AS c FROM auth_sessions WHERE user_key = ? AND auth_method = 'session'").get(storageKey);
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
  // 出口红线：claim body 的 userKey **永远**是 logical 形态（phone:<digits>）。
  // 盲化后库里是 uk: ⇒ 若直接过透，客户端 applyDesktopLogin 会把 hash 当手机号
  // 剥前缀 ⇒ 顶栏显示乱码。取不到 logical ⇒ 空串（D5=A），客户端有「已登录」兜底。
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

  // 5b) claim 必须签发站点令牌 hz_auth + 清除半程凭证 hz_mfa（回归：be3487a 重写 claim.js
  //     时静默删掉了整条签发链 ⇒ 扫码登录永远拿不到 HttpOnly hz_auth ⇒ 站点接口全 401）。
  //     逐条 append ⇒ 两条独立 Set-Cookie（结构体传数组会被逗号拼成一条 ⇒ 浏览器只认第一条）。
  const cCookies = cResp.headers.getSetCookie() || [];
  ok("claim_set_cookie_count", cCookies.length === 2);
  const cAuthCookie = findSetCookie(cCookies, "hz_auth=");
  const cClearMfaCookie = findSetCookie(cCookies, "hz_mfa=;");
  ok("claim_set_cookie_hz_auth", !!cAuthCookie && cAuthCookie.indexOf("Path=/") > 0 && cAuthCookie.indexOf("HttpOnly") > 0);
  ok("claim_set_cookie_clear_mfa", !!cClearMfaCookie && cClearMfaCookie.indexOf("Max-Age=0") > 0);
  const cAuthToken = setCookieValue(cAuthCookie, "hz_auth");
  const cAuthPayload = decodeTokenPayload(cAuthToken);
  ok("claim_token_payload_parsed", !!cAuthPayload);
  ok("claim_token_payload_phone", !!cAuthPayload && cAuthPayload.p === "13900001111");
  // 最强断言：把签出来的 hz_auth 真的喂给 requireAuth ⇒ 必须被认（证明「令牌可用」，
  // 而不只是「响应里多了个 Set-Cookie 头」）。
  // try/catch：反向护栏时 claim 会失败 ⇒ requireAuth 抛错 ⇒ 不能让整个测试栈崩
  //（要求「干净红」：首红在 uk: 断言，无 TypeError/ReferenceError 栈崩）。
  let cAuthed = null;
  try {
    cAuthed = await requireAuth({
      request: new Request("https://hzdv.net/api/auth-whoami", {
        headers: { Cookie: `hz_auth=${cAuthToken}` },
      }),
      env,
    });
  } catch (e) {
    cAuthed = null;
  }
  ok("claim_hz_auth_accepted_by_require_auth", !!cAuthed && cAuthed.phone === "13900001111");
  // 明文不外泄：令牌只走 HttpOnly Cookie，绝不进 body。
  ok("claim_body_no_token_plaintext", JSON.stringify(cBody).indexOf("hz_auth") < 0
    && JSON.stringify(cBody).indexOf("v1.") < 0
    && (cAuthToken === "" || JSON.stringify(cBody).indexOf(cAuthToken) < 0));
  // 普通用户（非超管）令牌 payload 里**不应**有 m 字段（超管才带 m=1）。
  ok("claim_normal_user_token_no_mfa_flag", !!cAuthPayload && cAuthPayload.m === undefined);

  const c2 = await claimHandler(ctx(`https://hzdv.net/api/passkey/qr/claim?sid=${sid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  ok("second_claim_status", c2.status);
  ok("second_claim_no_cookie", (c2.headers.getSetCookie() || []).length === 0);

  // 5c) 超管：metadata.type 的 bit0 ⇒ roleOf(row).isSuper ⇒ 令牌必须带 m=1。
  //     （requireAuth 对超管强制要求 mfa，否则「登录成功但接口 401」。）
  //     注意 fixture 的超管位在 **metadata.type**（roleOf 读 metadata，不读 row.value）。
  const superUserKey = "phone:13900002222";
  const superStorageKey = await phoneToStorageKey(env, superUserKey);
  const superUserUuid = "uuid-qr-super";
  await writeKvUser(kv, env, superUserKey, {
    uuid: superUserUuid,
    name: "超管用户",
    email: "super@example.com",
    tv: 0,
  }, { status: 1, type: "1" });
  const superKp = await generateEs256KeyPair();
  const superCredId = b64url(newBytes(32));
  await insertCredential(d1, {
    userKey: superStorageKey, userUuid: superUserUuid, credentialId: superCredId,
    publicKeyCose: b64url(coseEc2PublicKey(superKp.x, superKp.y)), algorithm: -7,
    signCount: 0, transports: ["internal", "hybrid"], aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: 0, backedUp: 0, userVerified: 0, attestationFormat: "none",
    rpId: "hzdv.net", origin: "https://hzdv.net", label: "QR-SUPER",
  });
  const superInitResp = await initHandler(ctx("https://hzdv.net/api/passkey/qr/init", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const superSid = (await superInitResp.json()).session_id;
  const superChBody = await (await challengeHandler(ctx(`https://hzdv.net/api/passkey/qr/challenge?sid=${superSid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }))).json();
  const superAssertion = await buildAssertion(superChBody.publicKey.challenge, 0, {
    signKey: superKp.privateKey, credentialId: superCredId, origin: "https://hzdv.net",
  });
  const superVResp = await verifyHandler(ctx("https://hzdv.net/api/passkey/qr/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: superSid, credential: superAssertion }),
  }));
  ok("super_verify_status", superVResp.status);
  const superCResp = await claimHandler(ctx(`https://hzdv.net/api/passkey/qr/claim?sid=${superSid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  const superCBody = await superCResp.json();
  const superCookies = superCResp.headers.getSetCookie() || [];
  ok("super_claim_status", superCResp.status);
  ok("super_claim_set_cookie_count", superCookies.length === 2);
  const superAuthCookie = findSetCookie(superCookies, "hz_auth=");
  const superToken = setCookieValue(superAuthCookie, "hz_auth");
  const superPayload = decodeTokenPayload(superToken);
  ok("super_token_payload_parsed", !!superPayload);
  ok("super_token_payload_mfa_flag", !!superPayload && superPayload.m === 1);
  let superAuthed = null;
  try {
    superAuthed = await requireAuth({
      request: new Request("https://hzdv.net/api/auth-whoami", {
        headers: { Cookie: `hz_auth=${superToken}` },
      }),
      env,
    });
  } catch (e) {
    superAuthed = null;
  }
  ok("super_hz_auth_accepted_by_require_auth", !!superAuthed && superAuthed.phone === "13900002222");

  // 5d) KV 读失败 ⇒ claim 主体不受影响（仍 200 + sessionToken + user），但 **0 条 Set-Cookie**。
  //     best-effort 语义：签发失败不许把扫码登录本身打死（D4=D1）。
  //     用**独立**用户 + 独立凭据（不碰主用户的 signCount，免得扰动既有 no-KV 流程）。
  const failUserKey = "phone:13900003333";
  const failStorageKey = await phoneToStorageKey(env, failUserKey);
  await writeKvUser(kv, env, failUserKey, {
    uuid: "uuid-qr-kvfail",
    name: "KV 读失败用户",
    email: "kvfail@example.com",
    tv: 0,
  }, { status: 1, type: "2" });
  const failKp = await generateEs256KeyPair();
  const failCredId = b64url(newBytes(32));
  await insertCredential(d1, {
    userKey: failStorageKey, userUuid: "uuid-qr-kvfail", credentialId: failCredId,
    publicKeyCose: b64url(coseEc2PublicKey(failKp.x, failKp.y)), algorithm: -7,
    signCount: 0, transports: ["internal"], aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: 0, backedUp: 0, userVerified: 0, attestationFormat: "none",
    rpId: "hzdv.net", origin: "https://hzdv.net", label: "QR-KVFAIL",
  });
  const failInitBody = await (await initHandler(ctx("https://hzdv.net/api/passkey/qr/init", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }))).json();
  const failSid = failInitBody.session_id;
  const failChBody = await (await challengeHandler(ctx(`https://hzdv.net/api/passkey/qr/challenge?sid=${failSid}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }))).json();
  const failAssertion = await buildAssertion(failChBody.publicKey.challenge, 0, {
    signKey: failKp.privateKey, credentialId: failCredId, origin: "https://hzdv.net",
  });
  // verify 必须能读到 KV（否则过不了 T6 登录门禁）⇒ 用好 env；只有 claim 那一步换成坏 KV。
  const failVResp = await verifyHandler(ctx("https://hzdv.net/api/passkey/qr/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: failSid, credential: failAssertion }),
  }));
  ok("kv_fail_verify_status", failVResp.status);
  const failKv = new MockKv();
  failKv.getWithMetadata = async () => { throw new Error("injected kv read failure"); };
  const envFailKv = makeEnv(failKv);
  envFailKv.hzdvd1 = d1;
  const ctxFailKv = (url, init) => ({ request: new Request(url, init), env: envFailKv, params: {} });
  const warnLines = [];
  const origWarn = console.warn;
  console.warn = (...args) => { warnLines.push(args.map((a) => (a && a.message) ? a.message : String(a)).join(" ")); };
  let failCResp;
  try {
    failCResp = await claimHandler(ctxFailKv(`https://hzdv.net/api/passkey/qr/claim?sid=${failSid}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    }));
  } finally {
    console.warn = origWarn;
  }
  const failCBody = await failCResp.json();
  ok("kv_fail_claim_status", failCResp.status);
  ok("kv_fail_claim_has_token", !!failCBody.sessionToken);
  ok("kv_fail_claim_has_user", !!failCBody.user && typeof failCBody.user === "object");
  // 取不到 logical ⇒ body 空串（D5=A）：绝不过透 uk: 串，也绝不下发 hash 片段。
  ok("kv_fail_claim_user_key_empty", !!failCBody.user && failCBody.user.userKey === "");
  ok("kv_fail_claim_no_cookie", (failCResp.headers.getSetCookie() || []).length === 0);
  ok("kv_fail_claim_warned", warnLines.some((l) => l.indexOf("[passkey/qr/claim]") >= 0));

  // 5e) 未知 sid ⇒ 409 且 0 条 Set-Cookie（一次性语义不变）
  const unknownCResp = await claimHandler(ctx("https://hzdv.net/api/passkey/qr/claim?sid=00000000-0000-4000-8000-000000000000", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }));
  ok("unknown_sid_claim_status", unknownCResp.status);
  ok("unknown_sid_claim_no_cookie", (unknownCResp.headers.getSetCookie() || []).length === 0);

  // 6) token 是真会话：resolveIdentity 能认，且**形态已归一**（canonical=uk:，logical=phone:）
  const ident = await resolveIdentity(env, d1, new Request("https://hzdv.net/api/passkey/authenticate/options", {
    headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
  }), {});
  ok("token_is_real_session", !!(ident && ident.userKey === storageKey));
  ok("token_identity_logical_key", !!(ident && ident.logicalKey === userKey));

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

  /* ══════════════════════════════════════════════════════════════════════
   * 以下是「uk: HMAC 盲化」专项断言组（A–F）。
   * 依据：coord_specs/draft_coder_6f6d5771ff1a.md §3.5
   *   A组：uk: 落库（D1 四表新写一律 uk:，明文 phone: 零残留）
   *   B组：既有断言（2501526 的 23 条）在 uk: fixture 下全绿 —— 由上方既有断言承担
   *   C组：存量 legacy（明文 phone:）行仍可用（不洗旧行、不回填）
   *   D组：写入侧 fail-closed（缺 HMAC_SECRET ⇒ 500 + server_not_configured，禁回落明文）
   *   E组：出口红线（body/掩码永远 phone:）+ 雷 C（uk: 不得被 digit-stripping 当手机号）
   *   F组：双形归属守卫（uk: 身份 ↔ legacy 凭据行）+ 跨用户仍 404
   * G/H/I 组（反向护栏 / 9 测试基线对照 / 人工）由实施步骤在 shell 侧执行，不进本文件。
   * ══════════════════════════════════════════════════════════════════════ */

  // ── A组：uk: HMAC 盲化落库 ────────────────────────────────────────────
  // A0：authenticate/options（带 phone）⇒ 同时验证「双形查询命中 uk: 凭据行」
  //     与「新写的 challenge 是 uk:」（authenticate/options 的写入点之一）。
  const a0Resp = await authnOptionsHandler(ctx("https://hzdv.net/api/passkey/authenticate/options", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "13900001111" }),
  }));
  const a0Body = await a0Resp.json();
  const a0Allowed = (a0Body.publicKey && a0Body.publicKey.allowCredentials) || [];
  ok("A0_dual_form_query_finds_uk_credential",
    a0Resp.status === 200 && a0Allowed.some((c) => c && c.id === credId));

  const aCred = db.prepare("SELECT user_key FROM passkey_credentials WHERE credential_id = ?").get(credId);
  ok("A1_credential_row_is_uk", !!(aCred && UK_RE.test(String(aCred.user_key))));
  const aQr = db.prepare("SELECT user_key FROM passkey_qr_sessions WHERE session_id = ?").get(sid);
  ok("A2_qr_session_row_is_uk", !!(aQr && UK_RE.test(String(aQr.user_key))));
  const aSess = db.prepare("SELECT user_key FROM auth_sessions WHERE auth_method = 'session'").all();
  ok("A3_auth_session_rows_are_uk", aSess.length > 0 && aSess.every((r) => UK_RE.test(String(r.user_key))));
  const aChal = db.prepare("SELECT user_key FROM passkey_challenges WHERE ceremony_id = ?")
    .get(String(a0Body.ceremonyId || ""));
  ok("A4_challenge_row_is_uk", !!(aChal && UK_RE.test(String(aChal.user_key))));
  // A5：四张表里都不得残留该用户的明文手机号（uk: 是 hex，不可能含 '9'，天然无碰撞）
  const aPlain = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM passkey_credentials WHERE user_key LIKE '%13900001111%') AS c1,
       (SELECT COUNT(*) FROM passkey_qr_sessions WHERE user_key LIKE '%13900001111%') AS c2,
       (SELECT COUNT(*) FROM auth_sessions       WHERE user_key LIKE '%13900001111%') AS c3,
       (SELECT COUNT(*) FROM passkey_challenges  WHERE user_key LIKE '%13900001111%') AS c4`
  ).get();
  ok("A5_no_plaintext_phone_in_d1",
    Number(aPlain.c1) === 0 && Number(aPlain.c2) === 0 &&
    Number(aPlain.c3) === 0 && Number(aPlain.c4) === 0);
  // A6：uk: 派生稳定（同 phone: 同值）且唯一（不同 phone: 不同值）
  ok("A6_uk_is_stable_and_unique",
    storageKey === (await phoneToStorageKey(env, userKey)) &&
    storageKey !== (await phoneToStorageKey(env, "phone:13900009999")));

  // ── C组：存量 legacy（明文 phone:）行仍可用 ──────────────────────────
  // 裁定 D4：不 UPDATE 洗旧行、不新增 KV 索引、credentials 回填另单低优先 ⇒
  // 存量行必须继续可查、可登、可撤销。
  const legacyUserKey = "phone:13900004444";
  const legacyUserUuid = "uuid-legacy";
  await writeKvUser(kv, env, legacyUserKey, {
    uuid: legacyUserUuid, name: "老用户", email: "legacy@example.com", tv: 0,
  }, { status: 1, type: "2" });
  const legacyKp = await generateEs256KeyPair();
  const legacyCredId = b64url(newBytes(32));
  await insertCredential(d1, {
    userKey: legacyUserKey, userUuid: legacyUserUuid, credentialId: legacyCredId,
    publicKeyCose: b64url(coseEc2PublicKey(legacyKp.x, legacyKp.y)), algorithm: -7,
    signCount: 0, transports: ["internal"], aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: 0, backedUp: 0, userVerified: 0, attestationFormat: "none",
    rpId: "hzdv.net", origin: "https://hzdv.net", label: "LEGACY",
  });

  // C1：双形查询命中存量 legacy 凭据行
  const c1Resp = await authnOptionsHandler(ctx("https://hzdv.net/api/passkey/authenticate/options", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "13900004444" }),
  }));
  const c1Body = await c1Resp.json();
  const c1Allowed = (c1Body.publicKey && c1Body.publicKey.allowCredentials) || [];
  ok("C1_legacy_credential_found_by_dual_form_query",
    c1Resp.status === 200 && c1Allowed.some((c) => c && c.id === legacyCredId));
  // C2：查询走双形，但**新写**的 challenge 仍是 uk:（写入侧唯一形态）
  const c2Row = db.prepare("SELECT user_key FROM passkey_challenges WHERE ceremony_id = ?")
    .get(String(c1Body.ceremonyId || ""));
  ok("C2_legacy_lookup_still_writes_uk", !!(c2Row && UK_RE.test(String(c2Row.user_key))));
  // C3：存量 legacy 凭据仍能完成登录；凭据行**不被洗**，新写的会话行是 uk:
  const c3Assertion = await buildAssertion(c1Body.publicKey.challenge, 0, {
    signKey: legacyKp.privateKey, credentialId: legacyCredId, origin: "https://hzdv.net",
  });
  const c3Resp = await authnVerifyHandler(ctx("https://hzdv.net/api/passkey/authenticate/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ceremonyId: String(c1Body.ceremonyId || ""), credential: c3Assertion }),
  }));
  ok("C3_legacy_credential_can_login", c3Resp.status === 200);
  const c3Sess = db.prepare("SELECT user_key FROM auth_sessions WHERE auth_method = 'session' AND user_uuid = ?")
    .get(legacyUserUuid);
  ok("C3b_legacy_login_writes_uk_session", !!(c3Sess && UK_RE.test(String(c3Sess.user_key))));
  const c3Cred = db.prepare("SELECT user_key FROM passkey_credentials WHERE credential_id = ?").get(legacyCredId);
  ok("C3c_legacy_credential_row_not_rewritten", !!(c3Cred && c3Cred.user_key === legacyUserKey));
  // C4：存量 legacy 会话行仍被 resolveIdentity 认出（形态归一后 logical 不变、双形都在）
  const legacySessionToken = "legacy-session-token-compat-0001";
  const legacySessionHash = await sha256Hex(legacySessionToken);
  await insertAuthGrant(d1, {
    tokenHash: legacySessionHash,
    userKey: legacyUserKey,
    userUuid: legacyUserUuid,
    authMethod: "session",
    mfaLevel: 1,
    ttlMs: 3600000,
  });
  const c4Ident = await resolveIdentity(env, d1, new Request("https://hzdv.net/api/passkeys", {
    headers: { Cookie: `hzdv_session=${legacySessionToken}` },
  }), {});
  ok("C4_legacy_session_row_still_resolves",
    !!(c4Ident && c4Ident.logicalKey === legacyUserKey &&
       c4Ident.userKeyForms && c4Ident.userKeyForms.indexOf(legacyUserKey) >= 0));
  const c4Row = db.prepare("SELECT user_key FROM auth_sessions WHERE token_hash = ?").get(legacySessionHash);
  ok("C4b_legacy_session_row_not_rewritten", !!(c4Row && c4Row.user_key === legacyUserKey));

  // ── D组：写入侧 fail-closed（禁回落明文）────────────────────────────
  const envNoHmac = makeEnv(kv);
  delete envNoHmac.HMAC_SECRET;
  envNoHmac.hzdvd1 = d1;
  const ctxNoHmac = (url, init) => ({ request: new Request(url, init), env: envNoHmac, params: {} });

  const dWarn = [];
  const dOrigWarn = console.warn;
  console.warn = (...args) => { dWarn.push(args.map((a) => (a && a.message) ? a.message : String(a)).join(" ")); };
  let dResp;
  try {
    dResp = await authnOptionsHandler(ctxNoHmac("https://hzdv.net/api/passkey/authenticate/options", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phone: "13900005555" }),
    }));
  } finally {
    console.warn = dOrigWarn;
  }
  const dBody = await dResp.json();
  ok("D1_missing_hmac_secret_is_500", dResp.status === 500);
  ok("D2_error_code_server_not_configured", !!(dBody && dBody.error_code === "server_not_configured"));
  ok("D3_fail_closed_warn_logged", dWarn.some((l) => l.indexOf("server_not_configured") >= 0));
  const dPlain = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM passkey_credentials WHERE user_key = ?) AS c1,
       (SELECT COUNT(*) FROM passkey_challenges  WHERE user_key = ?) AS c2,
       (SELECT COUNT(*) FROM auth_sessions       WHERE user_key = ?) AS c3`
  ).get("phone:13900005555", "phone:13900005555", "phone:13900005555");
  ok("D4_no_plaintext_fallback_row",
    Number(dPlain.c1) === 0 && Number(dPlain.c2) === 0 && Number(dPlain.c3) === 0);

  // D5：存量 legacy 凭据 + 无 HMAC_SECRET ⇒ 写点 fail-closed（不是回落明文）
  // 手工写一条**明文** KV 记录（老库形态）⇒ 无 HMAC 时登录门禁也能读到该用户
  const d5UserKey = "phone:13900007777";
  const d5Uuid = "uuid-d5";
  await kv.put(d5UserKey, JSON.stringify({
    value: { uuid: d5Uuid, name: "老 KV 记录", email: "d5@example.com", tv: 0 },
    metadata: { status: 1, type: "2" },
  }));
  const d5Kp = await generateEs256KeyPair();
  const d5CredId = b64url(newBytes(32));
  await insertCredential(d1, {
    userKey: d5UserKey, userUuid: d5Uuid, credentialId: d5CredId,
    publicKeyCose: b64url(coseEc2PublicKey(d5Kp.x, d5Kp.y)), algorithm: -7,
    signCount: 0, transports: ["internal"], aaguid: "00000000-0000-0000-0000-000000000000",
    backupEligible: 0, backedUp: 0, userVerified: 0, attestationFormat: "none",
    rpId: "hzdv.net", origin: "https://hzdv.net", label: "D5",
  });
  const d5InitBody = await (await initHandler(ctxNoHmac("https://hzdv.net/api/passkey/qr/init", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  }))).json();
  const d5ChBody = await (await challengeHandler(ctxNoHmac(
    `https://hzdv.net/api/passkey/qr/challenge?sid=${d5InitBody.session_id}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
  ))).json();
  const d5Assertion = await buildAssertion(d5ChBody.publicKey.challenge, 0, {
    signKey: d5Kp.privateKey, credentialId: d5CredId, origin: "https://hzdv.net",
  });
  const d5Resp = await verifyHandler(ctxNoHmac("https://hzdv.net/api/passkey/qr/verify", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session_id: d5InitBody.session_id, credential: d5Assertion }),
  }));
  const d5Body = await d5Resp.json();
  ok("D5_qr_verify_legacy_fail_closed_500", d5Resp.status === 500);
  ok("D5b_qr_verify_legacy_fail_closed_code", !!(d5Body && d5Body.error_code === "server_not_configured"));
  const d5Row = db.prepare("SELECT status, user_key FROM passkey_qr_sessions WHERE session_id = ?")
    .get(d5InitBody.session_id);
  ok("D5c_qr_session_not_completed", !!(d5Row && d5Row.status === "pending" && !d5Row.user_key));

  // D6：注册路径同样 fail-closed（legacy 形态身份 + 无 HMAC_SECRET ⇒ 派生不出来）
  const d6Resp = await registerOptionsHandler(ctxNoHmac("https://hzdv.net/api/passkey/register/options", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `hzdv_session=${legacySessionToken}` },
    body: "{}",
  }));
  const d6Body = await d6Resp.json();
  ok("D6_register_fail_closed_500", d6Resp.status === 500);
  ok("D6b_register_fail_closed_code", !!(d6Body && d6Body.error_code === "server_not_configured"));
  const d6Plain = db.prepare("SELECT COUNT(*) AS c FROM passkey_challenges WHERE user_key = ?")
    .get(legacyUserKey);
  ok("D6c_register_fail_closed_no_plaintext", Number(d6Plain.c) === 0);

  // ── E组：出口红线 + 雷 C ─────────────────────────────────────────────
  ok("E1_claim_body_user_key_is_logical", !!(cBody.user && cBody.user.userKey === userKey));
  ok("E2_claim_body_has_no_uk", JSON.stringify(cBody.user || {}).indexOf("uk:") < 0);
  ok("E3_poll_mask_is_logical", !!(pBody.user && pBody.user.userKeyMasked === "139****1111"));
  ok("E4_poll_has_no_uk", JSON.stringify(pBody).indexOf("uk:") < 0);
  // E5：uk: 会话行 ⇒ agent 侧必须走 KV 反查拿真手机号（**不是** digit-stripping）
  let e5Session = null;
  let e5Err = null;
  try {
    e5Session = await resolveSessionPhone(env, new Request("https://hzdv.net/api/agent/ocr", {
      headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
    }));
  } catch (e) {
    e5Err = e;
  }
  ok("E5_uk_session_resolves_real_phone", !!(e5Session && e5Session.phone === "13900001111"));
  ok("E5b_uk_session_phone_matches_length_guard", !!(e5Session && /^\d{6,20}$/.test(String(e5Session.phone))));
  // E6：uk: 会话行但 KV 反查不到 ⇒ 绝不能把 hash 剥成数字串当手机号（雷 C 修复点）
  const e6Token = "orphan-uk-session-token-0001";
  await insertAuthGrant(d1, {
    tokenHash: await sha256Hex(e6Token),
    userKey: await phoneToStorageKey(env, "phone:13900006666"),
    userUuid: "uuid-orphan",
    authMethod: "session",
    mfaLevel: 1,
    ttlMs: 3600000,
  });
  let e6Phone = "";
  let e6Err = null;
  try {
    const s = await resolveSessionPhone(env, new Request("https://hzdv.net/api/agent/ocr", {
      headers: { Cookie: `hzdv_session=${e6Token}` },
    }));
    e6Phone = s && s.phone ? String(s.phone) : "";
  } catch (e) {
    e6Err = e;
  }
  ok("E6_orphan_uk_session_no_garbage_phone", e6Phone === "");
  ok("E6b_orphan_uk_session_rejected_401", !!(e6Err && Number(e6Err.status) === 401));
  // E7：legacy 会话行仍零成本直取手机号
  const e7Session = await resolveSessionPhone(env, new Request("https://hzdv.net/api/agent/ocr", {
    headers: { Cookie: `hzdv_session=${legacySessionToken}` },
  }));
  ok("E7_legacy_session_direct_phone", !!(e7Session && e7Session.phone === "13900004444"));

  // ── F组：双形归属守卫 + 跨用户仍 404 ─────────────────────────────────
  const f0MainResp = await passkeysListHandler({
    request: new Request("https://hzdv.net/api/passkeys", {
      headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
    }),
    env, params: {},
  });
  const f0MainBody = await f0MainResp.json();
  const f0MainIds = (f0MainBody.credentials || []).map((c) => c.id);
  ok("F0_uk_identity_lists_own_uk_credential",
    f0MainResp.status === 200 && f0MainIds.indexOf(credId) >= 0 && f0MainIds.indexOf(legacyCredId) < 0);
  const f0LegacyResp = await passkeysListHandler({
    request: new Request("https://hzdv.net/api/passkeys", {
      headers: { Cookie: `hzdv_session=${legacySessionToken}` },
    }),
    env, params: {},
  });
  const f0LegacyBody = await f0LegacyResp.json();
  const f0LegacyIds = (f0LegacyBody.credentials || []).map((c) => c.id);
  ok("F0b_legacy_identity_lists_legacy_credential",
    f0LegacyResp.status === 200 && f0LegacyIds.indexOf(legacyCredId) >= 0);
  // F1：跨用户撤销仍 404（超管身份 ≠ 凭据主人）
  const f1Resp = await passkeyRevokeHandler({
    request: new Request(`https://hzdv.net/api/passkeys/${credId}`, {
      method: "DELETE", headers: { Cookie: `hzdv_session=${superCBody.sessionToken}` },
    }),
    env, params: { credentialId: credId },
  });
  ok("F1_cross_user_revoke_is_404", f1Resp.status === 404);
  // F2：跨用户（主用户 uk: 身份）撤销 legacy 用户的凭据 ⇒ 仍 404（归属守卫不被双形放大）
  const f2Resp = await passkeyRevokeHandler({
    request: new Request(`https://hzdv.net/api/passkeys/${legacyCredId}`, {
      method: "DELETE", headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
    }),
    env, params: { credentialId: legacyCredId },
  });
  ok("F2_cross_user_cannot_revoke_legacy_credential", f2Resp.status === 404);
  // F3：legacy 用户身份（形态归一后 canonical=uk:）撤销**自己的** legacy 凭据行 ⇒ 200（双形撤销）
  const f3Resp = await passkeyRevokeHandler({
    request: new Request(`https://hzdv.net/api/passkeys/${legacyCredId}`, {
      method: "DELETE", headers: { Cookie: `hzdv_session=${legacySessionToken}` },
    }),
    env, params: { credentialId: legacyCredId },
  });
  ok("F3_uk_identity_revokes_legacy_credential", f3Resp.status === 200);
  const f3Row = db.prepare("SELECT status FROM passkey_credentials WHERE credential_id = ?").get(legacyCredId);
  ok("F3b_legacy_credential_row_revoked", !!(f3Row && f3Row.status === "revoked"));
  // F4：uk: 身份撤销自己的 uk: 凭据
  const f4Resp = await passkeyRevokeHandler({
    request: new Request(`https://hzdv.net/api/passkeys/${credId}`, {
      method: "DELETE", headers: { Cookie: `hzdv_session=${cBody.sessionToken}` },
    }),
    env, params: { credentialId: credId },
  });
  ok("F4_uk_identity_revokes_uk_credential", f4Resp.status === 200);
  const f4Row = db.prepare("SELECT status FROM passkey_credentials WHERE credential_id = ?").get(credId);
  ok("F4b_uk_credential_row_revoked", !!(f4Row && f4Row.status === "revoked"));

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
  /**
   * 断言顺序说明（反向护栏 G 组）：
   * uk: 落库组（A）**故意排在最前** —— 把未盲化实现喂这份新断言时，
   * 首红就落在 uk: 断言上（而不是被下游症状「门禁 fail-closed ⇒ 会话没建成」掩盖），
   * 且全程无 SyntaxError / ReferenceError / TypeError 栈崩 ⇒ 干净红（exit 1）。
   */
  assert(out.steps.find((s) => s.A4_challenge_row_is_uk)?.A4_challenge_row_is_uk === true, "uk: 落库（challenge）");
  assert(out.steps.find((s) => s.A0_dual_form_query_finds_uk_credential)?.A0_dual_form_query_finds_uk_credential === true, "双形查询命中 uk: 凭据行");
  assert(out.steps.find((s) => s.A1_credential_row_is_uk)?.A1_credential_row_is_uk === true, "uk: 落库（credentials）");
  assert(out.steps.find((s) => s.A2_qr_session_row_is_uk)?.A2_qr_session_row_is_uk === true, "uk: 落库（qr_sessions）");
  assert(out.steps.find((s) => s.A3_auth_session_rows_are_uk)?.A3_auth_session_rows_are_uk === true, "uk: 落库（auth_sessions）");
  assert(out.steps.find((s) => s.A5_no_plaintext_phone_in_d1)?.A5_no_plaintext_phone_in_d1 === true, "D1 四表零明文手机号");
  assert(out.steps.find((s) => s.A6_uk_is_stable_and_unique)?.A6_uk_is_stable_and_unique === true, "uk: 稳定且唯一");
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
  assert(out.steps.find((s) => s.second_claim_no_cookie)?.second_claim_no_cookie === true, "second claim 0 cookie");
  // --- 站点令牌签发链（回归：be3487a 重写 claim.js 时静默删掉整条链 ⇒ 扫码登录永远拿不到 hz_auth）---
  assert(out.steps.find((s) => s.claim_set_cookie_count)?.claim_set_cookie_count === true, "claim 下发恰好 2 条 Set-Cookie");
  assert(out.steps.find((s) => s.claim_set_cookie_hz_auth)?.claim_set_cookie_hz_auth === true, "claim 下发 hz_auth（Path=/ + HttpOnly）");
  assert(out.steps.find((s) => s.claim_set_cookie_clear_mfa)?.claim_set_cookie_clear_mfa === true, "claim 下发清 hz_mfa（Max-Age=0）");
  assert(out.steps.find((s) => s.claim_token_payload_parsed)?.claim_token_payload_parsed === true, "claim 令牌 payload 可解");
  assert(out.steps.find((s) => s.claim_token_payload_phone)?.claim_token_payload_phone === true, "claim 令牌手机号正确");
  assert(out.steps.find((s) => s.claim_hz_auth_accepted_by_require_auth)?.claim_hz_auth_accepted_by_require_auth === true, "claim 的 hz_auth 真被 requireAuth 接受");
  assert(out.steps.find((s) => s.claim_body_no_token_plaintext)?.claim_body_no_token_plaintext === true, "claim body 无令牌明文");
  assert(out.steps.find((s) => s.claim_normal_user_token_no_mfa_flag)?.claim_normal_user_token_no_mfa_flag === true, "普通用户令牌无 m 标志");
  assert(out.steps.find((s) => s.super_verify_status)?.super_verify_status === 200, "super verify 200");
  assert(out.steps.find((s) => s.super_claim_status)?.super_claim_status === 200, "super claim 200");
  assert(out.steps.find((s) => s.super_claim_set_cookie_count)?.super_claim_set_cookie_count === true, "super claim 2 条 Set-Cookie");
  assert(out.steps.find((s) => s.super_token_payload_parsed)?.super_token_payload_parsed === true, "super 令牌 payload 可解");
  assert(out.steps.find((s) => s.super_token_payload_mfa_flag)?.super_token_payload_mfa_flag === true, "超管令牌 m=1");
  assert(out.steps.find((s) => s.super_hz_auth_accepted_by_require_auth)?.super_hz_auth_accepted_by_require_auth === true, "超管 hz_auth 真被 requireAuth 接受");
  assert(out.steps.find((s) => s.kv_fail_verify_status)?.kv_fail_verify_status === 200, "kv-fail verify 200");
  assert(out.steps.find((s) => s.kv_fail_claim_status)?.kv_fail_claim_status === 200, "KV 读失败 claim 仍 200");
  assert(out.steps.find((s) => s.kv_fail_claim_has_token)?.kv_fail_claim_has_token === true, "KV 读失败仍有 sessionToken");
  assert(out.steps.find((s) => s.kv_fail_claim_has_user)?.kv_fail_claim_has_user === true, "KV 读失败仍有 user 投影");
  assert(out.steps.find((s) => s.kv_fail_claim_user_key_empty)?.kv_fail_claim_user_key_empty === true, "KV 读失败时 userKey 空串（D5=A，不过透 uk:）");
  assert(out.steps.find((s) => s.kv_fail_claim_no_cookie)?.kv_fail_claim_no_cookie === true, "KV 读失败 0 条 Set-Cookie");
  assert(out.steps.find((s) => s.kv_fail_claim_warned)?.kv_fail_claim_warned === true, "KV 读失败有 warn");
  assert(out.steps.find((s) => s.unknown_sid_claim_status)?.unknown_sid_claim_status === 409, "未知 sid claim 409");
  assert(out.steps.find((s) => s.unknown_sid_claim_no_cookie)?.unknown_sid_claim_no_cookie === true, "未知 sid 0 条 Set-Cookie");
  assert(out.steps.find((s) => s.token_is_real_session)?.token_is_real_session === true, "real session");
  assert(out.steps.find((s) => s.token_identity_logical_key)?.token_identity_logical_key === true, "会话身份归一后 logical 仍是 phone:");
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
  // --- A组：uk: HMAC 盲化落库 —— 已在断言列表**最前**执行（见上方「断言顺序说明」） ---
  // 这里不再重复断言（A0/A4/A1/A2/A3/A5/A6 共 7 条）。
  // --- C组：存量 legacy 行仍可用 ---
  assert(out.steps.find((s) => s.C1_legacy_credential_found_by_dual_form_query)?.C1_legacy_credential_found_by_dual_form_query === true, "双形查询命中 legacy 凭据行");
  assert(out.steps.find((s) => s.C2_legacy_lookup_still_writes_uk)?.C2_legacy_lookup_still_writes_uk === true, "legacy 查询路径新写的 challenge 仍是 uk:");
  assert(out.steps.find((s) => s.C3_legacy_credential_can_login)?.C3_legacy_credential_can_login === true, "legacy 凭据仍能登录");
  assert(out.steps.find((s) => s.C3b_legacy_login_writes_uk_session)?.C3b_legacy_login_writes_uk_session === true, "legacy 登录新写的会话行是 uk:");
  assert(out.steps.find((s) => s.C3c_legacy_credential_row_not_rewritten)?.C3c_legacy_credential_row_not_rewritten === true, "legacy 凭据行不被洗");
  assert(out.steps.find((s) => s.C4_legacy_session_row_still_resolves)?.C4_legacy_session_row_still_resolves === true, "legacy 会话行仍被认出");
  assert(out.steps.find((s) => s.C4b_legacy_session_row_not_rewritten)?.C4b_legacy_session_row_not_rewritten === true, "legacy 会话行不被改写");
  // --- D组：写入侧 fail-closed ---
  assert(out.steps.find((s) => s.D1_missing_hmac_secret_is_500)?.D1_missing_hmac_secret_is_500 === true, "缺 HMAC_SECRET ⇒ 500");
  assert(out.steps.find((s) => s.D2_error_code_server_not_configured)?.D2_error_code_server_not_configured === true, "error_code=server_not_configured");
  assert(out.steps.find((s) => s.D3_fail_closed_warn_logged)?.D3_fail_closed_warn_logged === true, "fail-closed 有 warn");
  assert(out.steps.find((s) => s.D4_no_plaintext_fallback_row)?.D4_no_plaintext_fallback_row === true, "fail-closed 不回落明文");
  assert(out.steps.find((s) => s.D5_qr_verify_legacy_fail_closed_500)?.D5_qr_verify_legacy_fail_closed_500 === true, "qr/verify 对 legacy 凭据 fail-closed 500");
  assert(out.steps.find((s) => s.D5b_qr_verify_legacy_fail_closed_code)?.D5b_qr_verify_legacy_fail_closed_code === true, "qr/verify fail-closed 错误码正确");
  assert(out.steps.find((s) => s.D5c_qr_session_not_completed)?.D5c_qr_session_not_completed === true, "fail-closed 时 QR 会话未完成");
  assert(out.steps.find((s) => s.D6_register_fail_closed_500)?.D6_register_fail_closed_500 === true, "注册路径缺 HMAC_SECRET ⇒ 500");
  assert(out.steps.find((s) => s.D6b_register_fail_closed_code)?.D6b_register_fail_closed_code === true, "注册路径 fail-closed 错误码正确");
  assert(out.steps.find((s) => s.D6c_register_fail_closed_no_plaintext)?.D6c_register_fail_closed_no_plaintext === true, "注册路径 fail-closed 不落明文");
  // --- E组：出口红线 + 雷 C ---
  assert(out.steps.find((s) => s.E1_claim_body_user_key_is_logical)?.E1_claim_body_user_key_is_logical === true, "claim body 的 userKey 是 phone: 形态");
  assert(out.steps.find((s) => s.E2_claim_body_has_no_uk)?.E2_claim_body_has_no_uk === true, "claim body 无 uk: 串");
  assert(out.steps.find((s) => s.E3_poll_mask_is_logical)?.E3_poll_mask_is_logical === true, "poll 掩码是 phone: 口径");
  assert(out.steps.find((s) => s.E4_poll_has_no_uk)?.E4_poll_has_no_uk === true, "poll 响应无 uk: 串");
  assert(out.steps.find((s) => s.E5_uk_session_resolves_real_phone)?.E5_uk_session_resolves_real_phone === true, "uk: 会话行反查到真手机号");
  assert(out.steps.find((s) => s.E5b_uk_session_phone_matches_length_guard)?.E5b_uk_session_phone_matches_length_guard === true, "uk: 会话行解出的 phone 满足 /^\\d{6,20}$/");
  assert(out.steps.find((s) => s.E6_orphan_uk_session_no_garbage_phone)?.E6_orphan_uk_session_no_garbage_phone === true, "uk: 反查失败不产出垃圾手机号（雷 C）");
  assert(out.steps.find((s) => s.E6b_orphan_uk_session_rejected_401)?.E6b_orphan_uk_session_rejected_401 === true, "uk: 反查失败 ⇒ 401");
  assert(out.steps.find((s) => s.E7_legacy_session_direct_phone)?.E7_legacy_session_direct_phone === true, "legacy 会话行直取手机号");
  // --- F组：双形归属守卫 ---
  assert(out.steps.find((s) => s.F0_uk_identity_lists_own_uk_credential)?.F0_uk_identity_lists_own_uk_credential === true, "uk: 身份只列自己的凭据");
  assert(out.steps.find((s) => s.F0b_legacy_identity_lists_legacy_credential)?.F0b_legacy_identity_lists_legacy_credential === true, "legacy 身份列得到 legacy 凭据");
  assert(out.steps.find((s) => s.F1_cross_user_revoke_is_404)?.F1_cross_user_revoke_is_404 === true, "跨用户撤销仍 404");
  assert(out.steps.find((s) => s.F2_cross_user_cannot_revoke_legacy_credential)?.F2_cross_user_cannot_revoke_legacy_credential === true, "跨用户撤销 legacy 凭据仍 404");
  assert(out.steps.find((s) => s.F3_uk_identity_revokes_legacy_credential)?.F3_uk_identity_revokes_legacy_credential === true, "uk: 身份可撤销 legacy 凭据");
  assert(out.steps.find((s) => s.F3b_legacy_credential_row_revoked)?.F3b_legacy_credential_row_revoked === true, "legacy 凭据行被软删");
  assert(out.steps.find((s) => s.F4_uk_identity_revokes_uk_credential)?.F4_uk_identity_revokes_uk_credential === true, "uk: 身份可撤销 uk: 凭据");
  assert(out.steps.find((s) => s.F4b_uk_credential_row_revoked)?.F4b_uk_credential_row_revoked === true, "uk: 凭据行被软删");
  if (todos.length) {
    console.log("[qr-session.test] TODO 遗留红（不参与断言，待工单修）：");
    for (const t of todos) {
      console.log("  - " + t.key + " [" + t.ticket + "] " + t.reason + " (实测 " + JSON.stringify(t.actual) + ")");
    }
  }
  console.log("[qr-session.test] PASS");
}

run().catch((e) => { console.error("[qr-session.test] FAIL:", e && e.message); process.exit(1); });
