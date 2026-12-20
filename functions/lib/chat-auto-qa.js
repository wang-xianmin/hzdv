/**
 * gate 命中用户的对话自动转存企业问答候选池（宿主侧，waitUntil 后台执行）。
 *
 * 流程：llm-chat 在 assistant 行落库后经 host.js 调度本模块 → 读取已落库的
 * agent_conversation / agent_message 本轮 user+assistant → 企业相关性判定 →
 * 与 agent_enterprise_qa / agent_qa_gold 归一化查重（含 q_variants）→ 全新问题才
 * 以确定性 qaId 插入 agent_enterprise_qa(pending, prose, 无附件) → 复用
 * processNewQa 触发既有去重合并与开发小组微信通知。
 * 绝不写 agent_qa_gold、绝不 publish、绝不索引 gold；查重命中或已转存直接跳过。
 */
import { getConversation, getMessage } from "./agent-chat-store.js";
import { getEnterpriseQa, insertEnterpriseQa } from "./agent-qa-d1.js";
import { processNewQa } from "./qa-dedupe.js";
import { normalizeQuestion } from "./wx-notify.js";
import { normalizeCompanyRefs } from "./company-profile.js";
import {
  isCompanyCatalogQuery,
  detectCatalogKind,
} from "./catalog-query-intent.js";
import { getCatalogSynonymMap } from "./catalog-synonyms.js";
import { pickD1Binding } from "./cloudflare-bindings.js";
import { pickKvBinding } from "./kv-binding.js";

/** 归一化比较文本：与 qa-dedupe exact 判定同口径 */
export function normalizeQaCompareText(text) {
  return normalizeQuestion(normalizeCompanyRefs(text));
}

/** 确定性 qaId：同一 assistant 消息重复调度得到同一 ID（幂等拦重转存） */
export function buildAutoQaId(assistantMessageId) {
  const raw = String(assistantMessageId || "").trim();
  return "chat_" + raw.slice(0, 75);
}

/** 企业相关性判定：目录问句或可识别目录类别才转存（问候/翻译/普通常识不转） */
export function isEnterpriseAutoQaQuestion(question, synonymMap) {
  const q = String(question || "").trim();
  if (!q) return false;
  try {
    return !!(isCompanyCatalogQuery(q, synonymMap) || detectCatalogKind(q, synonymMap));
  } catch (e) {
    return false;
  }
}

function parseVariantsLenient(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

/** 查重扫描分页参数：id 游标分页，超上限 fail-closed（宁可不转存也不漏判重复） */
export const DEDUPE_SCAN_PAGE_SIZE = 200;
export const EXISTING_QA_SCAN_LIMIT = 5000;
export const EXISTING_GOLD_SCAN_LIMIT = 2000;

function dedupeOverflowError() {
  const err = new Error("dedupe_scan_overflow");
  err.code = "dedupe_scan_overflow";
  return err;
}

async function scanPagedTexts(makeStmt, limit, pickTexts) {
  const texts = [];
  let cursor = "";
  let scanned = 0;
  for (;;) {
    const rs = await makeStmt(cursor).all();
    const rows = (rs && rs.results) || [];
    if (!rows.length) break;
    scanned += rows.length;
    if (scanned > limit) throw dedupeOverflowError();
    for (const row of rows) pickTexts(row, texts);
    cursor = String(rows[rows.length - 1].id || cursor);
    if (rows.length < DEDUPE_SCAN_PAGE_SIZE) break;
  }
  return texts;
}

/** 有界分页读取已有问题文本（QA 上限 5000 行、gold 上限 2000 行，超过抛 dedupe_scan_overflow） */
export async function defaultListExistingQaTexts(d1) {
  const enterprise = await scanPagedTexts(
    (cursor) =>
      d1
        .prepare(
          "SELECT id, question, q_variants FROM agent_enterprise_qa WHERE deleted_at IS NULL AND id > ? ORDER BY id LIMIT ?"
        )
        .bind(cursor, DEDUPE_SCAN_PAGE_SIZE),
    EXISTING_QA_SCAN_LIMIT,
    (row, out) => {
      if (row && row.question) out.push(String(row.question));
      for (const v of parseVariantsLenient(row && row.q_variants)) out.push(String(v));
    }
  );
  const gold = await scanPagedTexts(
    (cursor) =>
      d1
        .prepare(
          "SELECT id, question_canonical, question_variants FROM agent_qa_gold WHERE is_active = 1 AND id > ? ORDER BY id LIMIT ?"
        )
        .bind(cursor, DEDUPE_SCAN_PAGE_SIZE),
    EXISTING_GOLD_SCAN_LIMIT,
    (row, out) => {
      if (row && row.question_canonical) out.push(String(row.question_canonical));
      for (const v of parseVariantsLenient(row && row.question_variants)) out.push(String(v));
    }
  );
  return { enterprise, gold };
}

function skipped(reason) {
  return { ok: false, skipped: true, reason };
}

/**
 * 直接执行一次自动转存（供调度与单测注入使用）。
 * opts: { conversation_id, message_id, assistant_message_id, gate?, waitUntil?,
 *   d1?, kv?, conversation?, user_message?, assistant_message?,
 *   deps?: { getConversation?, getMessage?, getEnterpriseQa?, insertEnterpriseQa?,
 *     processNewQa?, getCatalogSynonymMap?, listExistingQaTexts? } }
 */
export async function runChatAutoQaTransfer(env, opts) {
  const o = opts || {};
  const deps = o.deps || {};
  try {
    const conversationId = String(
      o.conversation_id || (o.conversation && o.conversation.id) || ""
    ).trim();
    const userMessageId = String(
      o.message_id || (o.user_message && o.user_message.id) || ""
    ).trim();
    const assistantMessageId = String(
      o.assistant_message_id || (o.assistant_message && o.assistant_message.id) || ""
    ).trim();
    if (!conversationId || !userMessageId || !assistantMessageId) {
      return skipped("missing_ids");
    }
    if (o.gate && o.gate.enabled !== true) return skipped("gate_disabled");

    const d1 = o.d1 || pickD1Binding(env || {});
    const kv = o.kv || pickKvBinding(env || {});
    if (!d1) return skipped("no_binding");

    const getConv = deps.getConversation || getConversation;
    const conv = o.conversation || (await getConv(d1, conversationId));
    if (!conv) return skipped("conversation_not_found");
    if (String(conv.status || "active") !== "active") {
      return skipped("conversation_inactive");
    }
    if (!(conv.gate && conv.gate.enabled === true)) return skipped("gate_disabled");

    const getMsg = deps.getMessage || getMessage;
    const userMsg = o.user_message || (await getMsg(d1, userMessageId));
    const asstMsg = o.assistant_message || (await getMsg(d1, assistantMessageId));
    if (!userMsg || !asstMsg) return skipped("message_not_found");
    if (userMsg.conversation_id && String(userMsg.conversation_id) !== conversationId) {
      return skipped("conversation_mismatch");
    }
    if (asstMsg.conversation_id && String(asstMsg.conversation_id) !== conversationId) {
      return skipped("conversation_mismatch");
    }
    if (userMsg.role !== "user" || asstMsg.role !== "assistant") {
      return skipped("role_mismatch");
    }
    if (userMsg.status === "deleted" || asstMsg.status === "deleted") {
      return skipped("message_deleted");
    }
    const question = String(userMsg.content_text || "").trim();
    const reply = String(asstMsg.content_text || "").trim();
    if (question.length < 2 || !reply) return skipped("empty_content");
    // 附件轮次留给现有 agent-qa-log/qa-scope 链路：auto-transfer 不搬运附件，避免丢附件与跨来源并发双插
    if (Array.isArray(userMsg.attachments) && userMsg.attachments.length) {
      return skipped("has_attachments");
    }
    if (Array.isArray(asstMsg.attachments) && asstMsg.attachments.length) {
      return skipped("has_attachments");
    }

    // 聊天范围话题命中（gate.scope==='topic'）：勾选内容即测试范围，绕过企业问题判定；
    // 其余既有查重/附件跳过/幂等/pending/processNewQa(skipGoldUpdate) 逻辑不变。
    const topicScope = !!(conv.gate && conv.gate.scope === "topic");
    if (!topicScope) {
      let synonymMap = null;
      try {
        const getMap = deps.getCatalogSynonymMap || getCatalogSynonymMap;
        synonymMap = await getMap(d1);
      } catch (e) {
        synonymMap = null;
      }
      if (!isEnterpriseAutoQaQuestion(question, synonymMap)) {
        return skipped("not_enterprise");
      }
    }

    const qaId = buildAutoQaId(assistantMessageId);
    const getQa = deps.getEnterpriseQa || getEnterpriseQa;
    const existingById = await getQa(d1, qaId, { include_deleted: true }).catch(() => null);
    if (existingById) return skipped("already_transferred");

    const target = normalizeQaCompareText(question);
    if (!target) return skipped("empty_question");
    let existingTexts;
    try {
      const listExisting = deps.listExistingQaTexts || defaultListExistingQaTexts;
      existingTexts = await listExisting(d1);
    } catch (e) {
      if (e && (e.code === "dedupe_scan_overflow" || String(e.message || "") === "dedupe_scan_overflow")) {
        console.error("[chat-auto-qa] dedupe scan overflow (fail-closed, skip transfer):", e);
        return { ok: false, skipped: true, reason: "dedupe_scan_overflow", error: String(e.message || e) };
      }
      console.error("[chat-auto-qa] dedupe scan failed:", e);
      return { ok: false, skipped: true, reason: "dedupe_scan_failed", error: String((e && e.message) || e) };
    }
    const enterpriseTexts = (existingTexts && existingTexts.enterprise) || [];
    for (const t of enterpriseTexts) {
      if (normalizeQaCompareText(t) === target) return skipped("existing_qa");
    }
    const goldTexts = (existingTexts && existingTexts.gold) || [];
    for (const t of goldTexts) {
      if (normalizeQaCompareText(t) === target) return skipped("existing_gold");
    }

    const insertQa = deps.insertEnterpriseQa || insertEnterpriseQa;
    let qa = null;
    try {
      qa = await insertQa(d1, {
        id: qaId,
        question,
        reply_text: reply,
        answer_mode: "prose",
        hits: [],
        intent_catalog: true,
        intent_tier: null,
        session_id: conv.session_id || conv.id || conversationId,
        user_phone: userMsg.user_phone || conv.user_phone || "",
        model_badge: asstMsg.model_badge || "",
        locale: "",
        question_attachments: [],
        reply_attachments: [],
      });
    } catch (e) {
      // 并发唯一冲突（另一来源已以同一确定性 id 插入）：重查 existing 按已转存收敛，不重复 process
      const raced = await getQa(d1, qaId, { include_deleted: true }).catch(() => null);
      if (raced) return skipped("already_transferred");
      throw e;
    }

    const processQa = deps.processNewQa || processNewQa;
    let processResult = null;
    let processError = "";
    try {
      processResult = await processQa(
        env,
        kv,
        d1,
        qa || { id: qaId, question, reply_text: reply },
        { skipGoldUpdate: true }
      );
    } catch (e) {
      processError = String((e && e.message) || e);
      console.error("[chat-auto-qa] processNewQa failed:", e);
    }
    return {
      ok: true,
      skipped: false,
      qa_id: qaId,
      ...(topicScope ? { topic_scope: true } : {}),
      process: processResult,
      ...(processError ? { process_error: processError } : {}),
    };
  } catch (e) {
    console.error("[chat-auto-qa] transfer failed:", e);
    return { ok: false, skipped: false, error: String((e && e.message) || e) };
  }
}

/**
 * 调度一次自动转存：绑定 waitUntil 时交平台后台执行，否则 fire-and-forget；
 * 两种路径都不阻塞调用方、不抛错。返回的 promise 供测试 await。
 */
export function scheduleChatAutoQaTransfer(env, opts) {
  const work = runChatAutoQaTransfer(env, opts).catch((e) => {
    console.error("[chat-auto-qa] transfer failed:", e);
    return { ok: false, error: String((e && e.message) || e) };
  });
  const waitUntil = opts && opts.waitUntil;
  if (typeof waitUntil === "function") {
    try {
      waitUntil(work);
    } catch (e) {}
  } else {
    work.catch(() => {});
  }
  return work;
}
