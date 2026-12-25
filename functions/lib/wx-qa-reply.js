/**
 * 开发小组在测试号对话框回复「编号 + 标准答案」→ 仅写入企业问答修订（不直接发布黄金问答）
 */
import { readWxuIndex } from "./wx-index.js";
import { readKvUser } from "./kv-secure.js";
import { isDevTeamMember, resolveQaCode, sendCustomText } from "./wx-notify.js";
import { getEnterpriseQa, updateEnterpriseQaReview } from "./agent-qa-d1.js";

const REPLY_RE = /^(?:【(\d{1,6})】\s*[:：,，、.。]?|(\d{1,6})\s*[:：,，、.。\s])\s*([\s\S]{2,})$/;

export function parseQaReply(text) {
  const m = String(text || "").trim().replace(/^「/, "").replace(/」$/, "").trim().match(REPLY_RE);
  if (!m) return null;
  const answer = m[3].trim().replace(/^(标准答案|标准答|答案)\s*[:：]?\s*/, "").trim();
  if (answer.length < 2) return null;
  return { code: Number(m[1] || m[2]), answer: answer.slice(0, 8000) };
}

/**
 * @returns {Promise<{ skipped?: string, revised?: string }>}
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

  const parsed = parseQaReply(text);
  if (!parsed) {
    await reply("请按「编号 空格 标准答案」回复，例如：7 我们的注射装置支持顶部注射");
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