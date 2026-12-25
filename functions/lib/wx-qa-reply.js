/**
 * 开发小组在测试号对话框：拉取全文 / 修订企业问答（不写黄金）
 */
import { readWxuIndex } from "./wx-index.js";
import { readKvUser } from "./kv-secure.js";
import {
  isDevTeamMember,
  resolveQaCode,
  sendCustomText,
  buildNotifyCustomBody,
} from "./wx-notify.js";
import { getEnterpriseQa, updateEnterpriseQaReview } from "./agent-qa-d1.js";

export const WX_QA_FORMAT_HELP =
  "查看原文（任选，例 45）：全文 45、45 全文、原文 45、45 原文、45全文、全文45（有无空格均可）。" +
  "提交修订：编号 空格 答案正文，或 答案正文 空格 编号。";

const REPLY_RE = /^(?:【(\d{1,6})】\s*[:：,，、.。]?|(\d{1,6})\s*[:：,，、.。\s])\s*([\s\S]{2,})$/;

const FETCH_PATTERNS = [
  /^(?:全文|原文)\s*(?:【?(\d{1,6})】?)\s*$/u,
  /^(?:【?(\d{1,6})】?)\s*(?:全文|原文)\s*$/u,
  /^(\d{1,6})(?:全文|原文)\s*$/u,
  /^(?:全文|原文)(\d{1,6})\s*$/u,
];

function normalizeIncomingText(text) {
  return String(text || "")
    .trim()
    .replace(/^「/, "")
    .replace(/」$/, "")
    .trim();
}

/** 拉取全文口令（八种等价，先 trim） */
export function parseFetchFullTextCommand(text) {
  const s = normalizeIncomingText(text);
  if (!s) return null;
  for (const re of FETCH_PATTERNS) {
    const m = s.match(re);
    if (m && m[1]) return { code: Number(m[1]) };
  }
  return null;
}

export function parseQaReply(text) {
  const m = normalizeIncomingText(text).match(REPLY_RE);
  if (!m) return null;
  const answer = m[3].trim().replace(/^(标准答案|标准答|答案)\s*[:：]?\s*/, "").trim();
  if (answer.length < 2) return null;
  return { code: Number(m[1] || m[2]), answer: answer.slice(0, 8000) };
}

/** 倒置修订：答案正文 空格 编号（必须有空格） */
export function parseQaReplyTrailingCode(text) {
  const s = normalizeIncomingText(text);
  const m = s.match(/^([\s\S]{2,}?)\s+(\d{1,6})\s*$/u);
  if (!m) return null;
  const answer = m[1].trim();
  if (answer.length < 2) return null;
  return { code: Number(m[2]), answer: answer.slice(0, 8000) };
}

function normalizeAnswerForSafetyBelt(answer) {
  return String(answer || "")
    .trim()
    .replace(/[。．.!！?？,，、；;]+$/u, "")
    .trim();
}

/** 漏网：本应按拉取处理，却被 REPLY_RE 收成「全文/原文」答案 */
export function isMisclassifiedFetchAsRevise(parsed) {
  if (!parsed || !parsed.answer) return false;
  const a = normalizeAnswerForSafetyBelt(parsed.answer);
  return a === "全文" || a === "原文";
}

export function parseDevTeamQaCommand(text) {
  return parseQaReply(text) || parseQaReplyTrailingCode(text);
}

/**
 * @returns {Promise<{ skipped?: string, revised?: string, fetched?: string }>}
 */
export async function handleDevTeamReply(env, kv, d1, openid, text) {
  if (!kv || !d1 || !openid) return { skipped: "no_binding" };
  const idx = await readWxuIndex(kv, env, openid).catch(() => null);
  if (!idx) return { skipped: "unbound" };
  const row = await readKvUser(kv, env, "phone:" + idx.phone).catch(() => null);
  if (!isDevTeamMember(row) || !row.value || row.value.wxu !== openid) return { skipped: "not_dev" };

  const reply = (msg) =>
    sendCustomText(env, kv, openid, msg).catch((e) =>
      console.warn("[wx-qa-reply] custom send failed:", e && e.message ? e.message : e)
    );

  const fetchCmd = parseFetchFullTextCommand(text);
  if (fetchCmd) {
    const qaId = await resolveQaCode(kv, fetchCmd.code);
    const qa = qaId ? await getEnterpriseQa(d1, qaId) : null;
    if (!qa) {
      await reply("找不到编号 " + fetchCmd.code + " 对应的问题（编号 30 天内有效）");
      return { skipped: "no_qa" };
    }
    const body = buildNotifyCustomBody(fetchCmd.code, qa);
    if (!body) {
      await reply(
        "编号 " +
          fetchCmd.code +
          " 的原文过长，无法在单条客服消息中展示，请到系统运维→企业问答查看。"
      );
      return { skipped: "body_too_long" };
    }
    const cj = await sendCustomText(env, kv, openid, body);
    if (!cj || cj.errcode !== 0) {
      const errcode = cj && cj.errcode != null ? cj.errcode : "no_response";
      await reply(
        "原文拉取失败（" +
          errcode +
          "）。本条口令已尝试打开客服会话，请稍后重试。"
      );
      return { skipped: "fetch_failed", errcode };
    }
    return { fetched: String(qa.id), code: fetchCmd.code };
  }

  const parsed = parseDevTeamQaCommand(text);
  if (parsed && isMisclassifiedFetchAsRevise(parsed)) {
    await reply(WX_QA_FORMAT_HELP);
    return { skipped: "fetch_misparse" };
  }
  if (!parsed) {
    await reply(WX_QA_FORMAT_HELP);
    return { skipped: "format" };
  }

  const qaId = await resolveQaCode(kv, parsed.code);
  const qa = qaId ? await getEnterpriseQa(d1, qaId) : null;
  if (!qa) {
    await reply("找不到编号 " + parsed.code + " 对应的问题（编号 30 天内有效）");
    return { skipped: "no_qa" };
  }

  const who = String((row.value && row.value.name) || "").slice(0, 20) + "(" + idx.phone.slice(-4) + ")";
  await updateEnterpriseQaReview(d1, qa.id, {
    review_status: "ok",
    corrected_reply: parsed.answer,
    review_note: "微信回答：" + who,
  });
  const qShort = String(qa.question || "").slice(0, 40);
  await reply(
    "已写入企业问答修订、尚未发布黄金问答。请到系统运维→企业问答点「发布回灌」。【" +
      parsed.code +
      "】" +
      qShort
  );
  return { revised: String(qa.id) };
}