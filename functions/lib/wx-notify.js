/**
 * 企业问答新问题 → 测试号模板消息，逐个推给开发小组
 * 开发小组成员（服务端判定，见 isDevTeamMember）= 未注销（status!==3）
 * 且 CNT_DEV=1（metadata.cnt_dev 第 5 位为 1，分字段存在时优先；否则按聚合 type 掩码 0x10 位兜底）
 * 且 A 类位 USER_TYPE_UA=1（typeMask & 0x40）且 uA_Tier>=4，且已绑微信（value.wxu，调用方另行检查）。
 * 注意：服务端判定只看 KV metadata/typeMask，绝不使用前端全局变量 USER_TYPE_CNT_DEV/USER_TYPE_UA
 * （前端全局可伪造，不能作为权限依据）。
 */
import { getMpAccessToken, ACCESS_TOKEN_KEY } from "./wx-mp.js";
import { listKvUserStorageKeys, readKvUserByStorageKey } from "./kv-secure.js";
import { roleOf } from "./auth-roles.js";
import { MASK_CLASS_A, PERSIST_MIN_UA_TIER } from "./agent-session.js";
import { writeAdminAudit } from "./agent-chat-store.js";

export const WX_NOTIFY_TEMPLATE_ID_DEFAULT = "uJJfsDsMiUSzPv8tn8pxOozm29AR3Y9gBlzWd2JJ9So";
const QUESTION_VALUE_MAX = 28;
const ANSWER_MAX = 200;
const NOTIFY_CUSTOM_MAX_BYTES = 2048;
const NOTIFY_CUSTOM_TRUNC_SUFFIX = "…（已截断）";
const QA_SEQ_KEY = "wxqa:seq";
const QA_CODE_PREFIX = "wxqa:n:";
const QA_CODE_TTL = 30 * 24 * 3600;

const CATEGORY_LABEL = { product: "产品", solution: "方案", case: "案例", service: "服务", other: "其他" };
const MODE_LABEL = {
  gold: "已有标准答",
  showcase_pointer: "已指向目录",
  catalog_miss: "目录里没找到",
  prose: "AI 自由回答",
};

/**
 * 微信模板 question 字段：先拼【code】+问句，总长上限 28，超长硬切、不加省略号。
 * TEMP：对照实验暂时取消超长硬切，超长时直接返回 rawQ；实验结束须恢复 slice。
 */
export function formatTemplateQuestionValue(code, questionText) {
  const q = String(questionText || "").replace(/\s+/g, " ").trim();
  const rawQ = "【" + code + "】" + q;
  if (rawQ.length <= QUESTION_VALUE_MAX) return rawQ;
  // TEMP(revert-exp): 对照试发，禁用 28 硬切；实验后恢复下一行 slice
  // return rawQ.slice(0, QUESTION_VALUE_MAX);
  return rawQ;
}

/**
 * cnt_dev 第 5 位（位值 16）判定，算法与登录后 USER_TYPE_CNT_DEV 相同：
 * 纯 0/1 串按二进制解析，否则按十进制；空或 NaN 为 0；(n & 16) !== 0 则为 1。
 */
function cntDevBitOn(raw) {
  if (raw == null || String(raw).trim() === "") return 0;
  const s = String(raw).trim();
  const n = /^[01]+$/.test(s) ? parseInt(s, 2) : parseInt(s, 10);
  if (!isFinite(n)) return 0;
  return (n & 16) !== 0 ? 1 : 0;
}

export function isDevTeamMember(row) {
  if (!row) return false;
  const role = roleOf(row);
  if (role.status === 3) return false;
  const meta = row.metadata || {};
  // CNT_DEV=1：cnt_dev 分字段存在时按第 5 位判定，否则聚合掩码 0x10 位兜底
  //（VPS KV 为聚合九位掩码模型 type_layout=v2，无 cnt_dev 分字段）
  const cntDev =
    meta.cnt_dev != null && String(meta.cnt_dev).trim() !== ""
      ? cntDevBitOn(meta.cnt_dev) === 1
      : (role.typeMask & 0x10) !== 0;
  if (!cntDev) return false;
  // A 类位 USER_TYPE_UA=1（录制门禁同口径 MASK_CLASS_A=0x40）
  if ((role.typeMask & MASK_CLASS_A) === 0) return false;
  // uA_Tier>=4（metadata.uA_Tier 优先，缺失回退小写 ua_tier；非有限数视为不达标）
  const tier = Number(meta.uA_Tier != null ? meta.uA_Tier : meta.ua_tier);
  return Number.isFinite(tier) && tier >= PERSIST_MIN_UA_TIER;
}

export function normalizeQuestion(q) {
  return String(q || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/[吗呢啊吧呀哦嘛]+$/u, "");
}

export function maskPhone(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.length >= 7) return d.slice(0, 3) + "****" + d.slice(-4);
  return d || "未知";
}

function fmtBeijing(ms) {
  const t = Number(ms) || Date.now();
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

export async function listDevTeamOpenids(kv, env, stats) {
  const out = new Set();
  const st = stats || {};
  Object.assign(st, { keys: 0, read: 0, readErr: 0, cntDev: 0, withWxu: 0, firstErr: "" });
  const keys = await listKvUserStorageKeys(kv);
  st.keys = keys.length;
  for (const sk of keys) {
    try {
      const row = await readKvUserByStorageKey(kv, env, sk);
      if (!row) continue;
      st.read++;
      const isDev = isDevTeamMember(row);
      if (isDev) st.cntDev++;
      const wxu = row.value && typeof row.value.wxu === "string" ? row.value.wxu.trim() : "";
      if (wxu) st.withWxu++;
      if (wxu && isDev) out.add(wxu);
    } catch (e) {
      st.readErr++;
      if (!st.firstErr) st.firstErr = String((e && e.message) || e).slice(0, 120);
    }
  }
  return Array.from(out);
}

async function postMp(env, kv, path, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getMpAccessToken(env, kv);
    const res = await fetch(
      "https://api.weixin.qq.com/cgi-bin/" + path + "?access_token=" + encodeURIComponent(token),
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }
    );
    const j = await res.json().catch(() => ({}));
    if ((j.errcode === 40001 || j.errcode === 42001) && attempt === 0) {
      await kv.delete(ACCESS_TOKEN_KEY).catch(() => {});
      continue;
    }
    return j;
  }
  return {};
}

function sendTemplate(env, kv, openid, data) {
  return postMp(env, kv, "message/template/send", {
    touser: openid,
    template_id: env.WX_NOTIFY_TEMPLATE_ID || WX_NOTIFY_TEMPLATE_ID_DEFAULT,
    data,
  });
}

export function sendCustomText(env, kv, openid, content) {
  return postMp(env, kv, "message/custom/send", {
    touser: openid,
    msgtype: "text",
    text: { content: String(content || "") },
  });
}

function utf8ByteLength(str) {
  return new TextEncoder().encode(String(str || "")).length;
}

function buildNotifyCustomUsage(code) {
  return (
    "用法：复制上方「原回复」修改后，按「" +
    code +
    " 新答案」发回（勿以【" +
    code +
    "】或整段粘贴开头）。点击服务通知不会打开网站。"
  );
}

function assembleNotifyCustomBody(code, q, aLine) {
  return (
    "编号：" +
    code +
    "\n问题：" +
    q +
    "\n原回复：" +
    aLine +
    "\n\n" +
    buildNotifyCustomUsage(code)
  );
}

export function buildNotifyCustomBody(code, qa) {
  const q0 = String((qa && qa.question) || "").trim();
  let a0 = String((qa && qa.reply_text) || "").trim();
  if (!a0) a0 = "（无）";

  let body = assembleNotifyCustomBody(code, q0, a0);
  if (utf8ByteLength(body) <= NOTIFY_CUSTOM_MAX_BYTES) return body;

  let q = q0;
  let a = a0;
  let aLine = a;
  let needTruncSuffix = false;

  let aChars = Array.from(a);
  while (
    aChars.length > 0 &&
    utf8ByteLength(assembleNotifyCustomBody(code, q, aChars.join(""))) > NOTIFY_CUSTOM_MAX_BYTES
  ) {
    aChars.pop();
    needTruncSuffix = true;
  }
  a = aChars.join("");

  if (!needTruncSuffix && utf8ByteLength(assembleNotifyCustomBody(code, q, a)) <= NOTIFY_CUSTOM_MAX_BYTES) {
    return assembleNotifyCustomBody(code, q, a);
  }

  if (needTruncSuffix || utf8ByteLength(assembleNotifyCustomBody(code, q, a)) > NOTIFY_CUSTOM_MAX_BYTES) {
    needTruncSuffix = true;
    aLine = a + NOTIFY_CUSTOM_TRUNC_SUFFIX;
    body = assembleNotifyCustomBody(code, q, aLine);
    if (utf8ByteLength(body) <= NOTIFY_CUSTOM_MAX_BYTES) return body;

    aChars = Array.from(a);
    while (
      aChars.length > 0 &&
      utf8ByteLength(assembleNotifyCustomBody(code, q, aChars.join("") + NOTIFY_CUSTOM_TRUNC_SUFFIX)) >
        NOTIFY_CUSTOM_MAX_BYTES
    ) {
      aChars.pop();
    }
    a = aChars.join("");
    aLine = a + NOTIFY_CUSTOM_TRUNC_SUFFIX;
    body = assembleNotifyCustomBody(code, q, aLine);
    if (utf8ByteLength(body) <= NOTIFY_CUSTOM_MAX_BYTES) return body;
  }

  let qChars = Array.from(q);
  while (
    qChars.length > 0 &&
    utf8ByteLength(assembleNotifyCustomBody(code, qChars.join(""), aLine)) > NOTIFY_CUSTOM_MAX_BYTES
  ) {
    qChars.pop();
  }
  q = qChars.join("");
  body = assembleNotifyCustomBody(code, q, aLine);
  if (utf8ByteLength(body) > NOTIFY_CUSTOM_MAX_BYTES) return null;
  return body;
}

async function writeWxNotifyCustomFailedAudit(d1, env, qaId, code, openid, detail) {
  const openid_tail = String(openid || "").slice(-6);
  const noteObj = {
    wx_code: code,
    openid_tail,
  };
  if (detail && detail.errcode != null) noteObj.errcode = detail.errcode;
  if (detail && detail.error) noteObj.error = String(detail.error).slice(0, 200);
  const note = JSON.stringify(noteObj).slice(0, 480);
  await writeAdminAudit(d1, {
    admin_phone: String((env && env.MAINTENANCE_ADMIN_PHONE) || "wx-notify"),
    action: "wx_notify_custom_send_failed",
    target_type: "qa",
    target_id: String(qaId),
    ip: "",
    user_agent: "",
    note,
  }).catch(() => {});
}

export async function allocQaCode(kv, qaId) {
  const n = (Number(await kv.get(QA_SEQ_KEY)) || 0) + 1;
  await kv.put(QA_SEQ_KEY, String(n));
  await kv.put(QA_CODE_PREFIX + n, String(qaId), { expirationTtl: QA_CODE_TTL });
  return n;
}

export async function resolveQaCode(kv, code) {
  const id = await kv.get(QA_CODE_PREFIX + Number(code));
  return id ? String(id) : "";
}

export async function forgetQaCode(kv, code) {
  if (!code) return;
  await kv.delete(QA_CODE_PREFIX + Number(code));
}

/** 录制总开关（M5）：agentChatRecordEnabled（user_settings.__system__，默认开） */
async function recordEnabled(d1) {
  try {
    const row = await d1
      .prepare("SELECT settings_json FROM user_settings WHERE user_id = ?")
      .bind("__system__")
      .first();
    if (!row || !row.settings_json) return true;
    const obj = JSON.parse(String(row.settings_json));
    const sw = obj && obj.agentChatRecordEnabled;
    if (sw === undefined || sw === null) return true;
    return !(Number(sw) === 0 || sw === false);
  } catch (e) {
    return true;
  }
}

/**
 * @returns {Promise<{ skipped?: string, recipients?: number, sent?: number, failed?: any[] }>}
 */
export async function notifyDevTeamOfNewQuestion(env, kv, d1, qa) {
  if (!qa || !kv || !d1) return { skipped: "no_binding" };
  if (qa.answer_mode === "gold") return { skipped: "gold" };
  if (!env.WX_MP_APPID || !env.WX_MP_APPSECRET) return { skipped: "no_mp" };
  // M5：录制总开关关闭 → 停止微信通知
  if (!(await recordEnabled(d1))) {
    console.log("[wx-notify] skipped: recording_disabled", qa.id);
    return { skipped: "recording_disabled" };
  }

  const stats = {};
  const openids = await listDevTeamOpenids(kv, env, stats);
  if (!openids.length) return { skipped: "no_recipient", stats };

  const code = await allocQaCode(kv, qa.id);
  await d1
    .prepare("UPDATE agent_enterprise_qa SET wx_code = ? WHERE id = ?")
    .bind(code, String(qa.id))
    .run()
    .catch(() => {});
  const a = String(qa.reply_text || "").replace(/\s+/g, " ").trim();
  // 模板附件数摘要（R8 §9）
  const attachCount =
    (Array.isArray(qa.question_attachments) ? qa.question_attachments.length : 0) +
    (Array.isArray(qa.reply_attachments) ? qa.reply_attachments.length : 0);
  const attachNote = attachCount ? "（附 " + attachCount + " 张图）" : "";
  const data = {
    question: { value: formatTemplateQuestionValue(code, qa.question) },
    answer: { value: a ? (a.length > ANSWER_MAX ? a.slice(0, ANSWER_MAX) + "…" : a) : "（无）" },
    hint: {
      value:
        "模板仅摘要。查看原文：全文 " +
        code +
        "、" +
        code +
        " 全文等（有无空格均可）；修订：" +
        code +
        " 空格 答案正文，或 答案正文 空格 " +
        code +
        "。" +
        attachNote,
    },
    category: { value: CATEGORY_LABEL[qa.category] || qa.category || "其他" },
    mode: { value: MODE_LABEL[qa.answer_mode] || qa.answer_mode || "未知" },
    asker: { value: maskPhone(qa.user_phone) },
    time: { value: fmtBeijing(qa.created_at) },
  };

  let sent = 0;
  let custom_sent = 0;
  const failed = [];
  const custom_failed = [];
  const customBody = buildNotifyCustomBody(code, qa);
  for (const openid of openids) {
    try {
      const j = await sendTemplate(env, kv, openid, data);
      if (j && j.errcode === 0) {
        sent++;
        if (!customBody) {
          custom_failed.push({ openid_tail: String(openid).slice(-6), errcode: "body_too_long" });
          await writeWxNotifyCustomFailedAudit(d1, env, qa.id, code, openid, {
            errcode: "body_too_long",
          });
          continue;
        }
        try {
          const cj = await sendCustomText(env, kv, openid, customBody);
          if (cj && cj.errcode === 0) {
            custom_sent++;
          } else {
            const errcode = cj && cj.errcode != null ? cj.errcode : "no_response";
            custom_failed.push({ openid_tail: String(openid).slice(-6), errcode });
            await writeWxNotifyCustomFailedAudit(d1, env, qa.id, code, openid, { errcode });
          }
        } catch (e) {
          const error = String((e && e.message) || e);
          custom_failed.push({ openid_tail: String(openid).slice(-6), error });
          await writeWxNotifyCustomFailedAudit(d1, env, qa.id, code, openid, { error });
        }
      } else {
        failed.push(j && j.errcode != null ? j.errcode : "no_response");
      }
    } catch (e) {
      failed.push(String((e && e.message) || e));
    }
  }
  if (failed.length > 0) {
    const note =
      "wx_code=" +
      code +
      " sent=" +
      sent +
      " recipients=" +
      openids.length +
      " failed=" +
      JSON.stringify(failed);
    await writeAdminAudit(d1, {
      admin_phone: String((env && env.MAINTENANCE_ADMIN_PHONE) || "wx-notify"),
      action: "wx_template_send_failed",
      target_type: "qa",
      target_id: String(qa.id),
      ip: "",
      user_agent: "",
      note: note.slice(0, 2000),
    }).catch(() => {});
  }
  console.log(
    "[wx-notify]",
    qa.id,
    JSON.stringify({ recipients: openids.length, sent, custom_sent, failed, custom_failed, code })
  );
  return { recipients: openids.length, sent, custom_sent, failed, custom_failed, code };
}