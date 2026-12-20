/**
 * POST /api/agent-qa-log
 * 企业相关问答打点（登录用户）。仅记 catalog / 企业问，不写黄金库。
 *
 * Body: {
 *   phone, question, reply_text?, answer_mode?, hits?,
 *   category?, category_source?, intent_tier?, intent_catalog?,
 *   session_id?, model_badge?, locale?,
 *   qa_id?,            // 附件上传时服务端预生成的 qa_id（N2）
 *   source_assistant_message_id?, // chat 成功路径回填的 assistant 消息 id；
 *                                 // 无 qa_id 时与 auto-transfer 共享确定性行 id（chat_<id>）防并发双插
 *   attachments?: [{ attachment_id }]   // 问题侧（side=q）附件引用
 * }
 *
 * 流程顺序写死（草案 R8 §9）：
 *   1) 会话全链前置（resolveSessionPhone → loadOpsUser）：401/403，**零副作用**
 *   2) persistEnabled 断言：false → skipped=recording_disabled|not_gate（零 D1 写）
 *   3) 企业性复判（非企业问 → skipped=not_enterprise）
 *   4) 附件解析（M2/P1/防晋升）→ 写前权威计数
 *   5) staging → final 复制（N2；全部成功才 insert QA）
 *   6) insert QA（双附件列只存 final key；MF1：updated_at=created_at）
 *   7) waitUntil(processNewQa) + waitUntil(删 staging)
 */

import { ensureAllD1Tables } from "../lib/d1-schema.js";
import { pickD1Binding, pickR2Binding } from "../lib/cloudflare-bindings.js";
import {
  requireAgentSession,
  resolvePersistGate,
  agentSessionErrorResponse,
} from "../lib/agent-session.js";
import {
  insertEnterpriseQa,
  getEnterpriseQa,
} from "../lib/agent-qa-d1.js";
import {
  detectCatalogKind,
  isCompanyCatalogQuery,
  resolveEnterpriseCategory,
} from "../lib/catalog-query-intent.js";
import { getCatalogSynonymMap } from "../lib/catalog-synonyms.js";
import { pickKvBinding } from "../lib/kv-binding.js";
import { processNewQa } from "../lib/qa-dedupe.js";
import { buildAutoQaId } from "../lib/chat-auto-qa.js";
import {
  ATTACH_MAX_PER_MESSAGE,
  ATTACH_STATUS_ACTIVE,
  buildAttachmentMeta,
  copyStagingAttachmentsToFinal,
  countAttachmentStash,
  deleteAttachmentStash,
  deleteR2Object,
  listAttachmentStash,
  getAttachmentStash,
  resolveQaAttachmentRefs,
  stageStashPrefix,
} from "../lib/agent-attachments.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(status, code, message, hint) {
  const body = { success: false, error: message, code };
  if (hint) body.hint = hint;
  return jsonResponse(body, status);
}

/**
 * 可检索文本 = 用户文本 + caption/OCR 摘要（M6）。
 * 说明：question 列保留用户原文（审核可读、可编辑）；caption/OCR 只进嵌入文本与附件列，
 * 绝不把 attachments_json / base64 混入文本列。
 */
export function composeQaSearchText(question, attachments) {
  const base = String(question || "").trim();
  const parts = [];
  for (const a of attachments || []) {
    const cap = String((a && a.caption) || "").trim();
    const ocr = String((a && a.ocr_text) || "").trim();
    if (cap) parts.push(cap);
    else if (ocr) parts.push(ocr.slice(0, 200));
  }
  if (!parts.length) return base;
  return (base + " " + parts.join(" ").slice(0, 500)).trim();
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
  }

  // 1) 会话全链前置：会话 → 用户记录 → 一致性（全部零副作用）
  let session = null;
  try {
    session = await requireAgentSession(env, request, { phone: body.phone || "" });
  } catch (err) {
    return agentSessionErrorResponse(err);
  }

  const question = String(body.question || body.message || "").trim();
  if (!question) {
    return jsonResponse({ success: false, error: "缺少 question" }, 400);
  }

  const intentCatalog = body.intent_catalog !== false && body.intentCatalog !== false;
  const forceEnterprise = !!(body.enterprise || body.force);
  let synonymMap = null;
  const d1 = pickD1Binding(env);
  if (!d1) {
    return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  }
  const kv = pickKvBinding(env);
  const r2 = pickR2Binding(env);

  // 2) persistEnabled 断言（非 gate / 总开关关 → 零 D1 写）
  const gate = await resolvePersistGate(env, d1, session.user);
  if (!gate.enabled) {
    const reason = String(gate.reason || "not_gate");
    console.log("[qa-log] skipped:", reason, session.phone);
    return jsonResponse({
      success: true,
      skipped: true,
      reason,
      phone: session.phone,
    });
  }

  try {
    await ensureAllD1Tables(d1);
  } catch (e) {
    return jsonResponse({ success: false, error: String(e.message || e) }, 500);
  }

  try {
    synonymMap = await getCatalogSynonymMap(d1);
  } catch (e) {
    synonymMap = null;
  }

  // 3) 企业性复判
  const company =
    forceEnterprise ||
    intentCatalog ||
    isCompanyCatalogQuery(question, synonymMap) ||
    !!detectCatalogKind(question, synonymMap);

  if (!company) {
    return jsonResponse({
      success: true,
      skipped: true,
      reason: "not_enterprise",
    });
  }

  const hits = Array.isArray(body.hits)
    ? body.hits
    : Array.isArray(body.catalogItems)
      ? body.catalogItems
      : [];

  let category = body.category;
  let category_source = body.category_source || body.categorySource;
  if (!category) {
    const resolved = resolveEnterpriseCategory(question, hits, synonymMap);
    category = resolved.category;
    category_source = resolved.category_source;
  }

  // 4) 附件解析（M2 / P1 / 防晋升）
  const qaId = String(body.qa_id || body.qaId || "").trim();
  const resolved = await resolveQaAttachmentRefs(kv, body, {
    owner: session.phone,
    qa_id: qaId,
  });
  if (!resolved.ok) {
    console.warn(
      "[qa-log] attachment rejected:",
      resolved.code,
      resolved.reason,
      resolved.attachment_id
    );
    return errorResponse(
      resolved.status || 400,
      resolved.code || "ATTACH_REJECTED",
      "附件校验失败：" + (resolved.reason || ""),
      resolved.hint
    );
  }
  const refs = resolved.attachments || [];

  // 4b) 写前权威计数（维度内 ≤6；deleted 不计）
  if (qaId && kv) {
    const used = await countAttachmentStash(kv, stageStashPrefix(qaId));
    if (used >= ATTACH_MAX_PER_MESSAGE) {
      return errorResponse(
        400,
        "ATTACH_LIMIT_EXCEEDED",
        `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`
      );
    }
  }

  // QA 行 id：附件上传时服务端预生成 qa_id（N2）优先；
  // chat 成功路径无显式 qa_id 时与后台 auto-transfer 共享确定性键
  // chat_<source_assistant_message_id>（buildAutoQaId），两来源同键防并发双插。
  const sourceAssistantId = String(
    body.source_assistant_message_id || body.sourceAssistantMessageId || ""
  ).trim();
  const sharedAutoQaId =
    !qaId && sourceAssistantId ? buildAutoQaId(sourceAssistantId) : "";
  const existingResponse = (row) =>
    jsonResponse({
      success: true,
      id: row.id,
      qa: row,
      skipped: "existing",
      persist: { status: "existing", qa_id: row.id },
    });
  let rowId = "";
  if (qaId) {
    const existing = await getEnterpriseQa(d1, qaId).catch(() => null);
    if (existing) {
      return errorResponse(400, "QA_ALREADY_EXISTS", "该 qa_id 已存在 QA 行");
    }
    rowId = qaId;
  } else if (sharedAutoQaId) {
    const existing = await getEnterpriseQa(d1, sharedAutoQaId, {
      include_deleted: true,
    }).catch(() => null);
    if (existing) {
      // auto-transfer 已以同一确定性键转存：直接返回 existing，不重复 insert/process
      //（带附件且 shared id 已存在时同样兜底，避免重复 insert/process）
      return existingResponse(existing);
    }
    rowId = sharedAutoQaId;
  }

  // 5) staging → final 复制（N2：全部成功才 insert QA）
  let finalAttachments = [];
  if (refs.length) {
    if (!r2) {
      return errorResponse(500, "R2_NOT_CONFIGURED", "R2 not configured");
    }
    try {
      finalAttachments = await copyStagingAttachmentsToFinal(
        r2,
        refs,
        rowId || qaId,
        "q"
      );
    } catch (e) {
      console.error("[qa-log] staging→final copy failed:", e);
      return errorResponse(
        400,
        "ATTACH_COPY_FAILED",
        String((e && e.message) || e),
        "附件复制失败，请重新上传"
      );
    }
  }

  const attachmentMetas = finalAttachments.map((a) => buildAttachmentMeta(a));
  // question 列保留用户原文；caption/OCR 摘要进嵌入文本（M6，见 qa-dedupe.backfillEmbeddings）
  const searchText = question;

  try {
    let row;
    try {
      row = await insertEnterpriseQa(d1, {
        id: rowId || undefined,
        question: searchText,
        reply_text: body.reply_text || body.replyText || body.text || "",
        answer_mode: body.answer_mode || body.answerMode || "prose",
        hits,
        category,
        category_source,
        intent_tier: body.intent_tier != null ? body.intent_tier : body.intentTier,
        intent_catalog: true,
        session_id: body.session_id || body.sessionId || "",
        user_phone: session.phone,
        model_badge: body.model_badge || body.modelBadge || "",
        locale: body.locale || body.lang || "",
        question_attachments: attachmentMetas,
        reply_attachments: [],
      });
    } catch (e) {
      // 并发唯一冲突（auto-transfer 或另一请求已以共享键插入）：重查 existing 收敛，不重复 process
      if (sharedAutoQaId) {
        const raced = await getEnterpriseQa(d1, sharedAutoQaId, {
          include_deleted: true,
        }).catch(() => null);
        if (raced) return existingResponse(raced);
      }
      throw e;
    }
    const notifyJob = processNewQa(env, kv, d1, row)
      .then((r) => console.log("[qa-process] result", row.id, JSON.stringify(r)))
      .catch((e) => console.warn("[qa-process] failed:", e && e.message ? e.message : e));
    if (typeof context.waitUntil === "function") context.waitUntil(notifyJob);

    // 7) staging 清理（QA 行已落库，终态对象已就位）
    if (qaId && kv && refs.length) {
      const cleanup = (async () => {
        const keys = await listAttachmentStash(kv, stageStashPrefix(qaId));
        for (const key of keys) {
          const rec = await getAttachmentStash(kv, key);
          if (!rec) continue;
          if (String(rec.status || ATTACH_STATUS_ACTIVE) !== ATTACH_STATUS_ACTIVE) continue;
          const src = String(rec.r2_key || "");
          if (src.indexOf("agent/qa/_stage/") === 0) {
            await deleteR2Object(r2, src);
          }
          await deleteAttachmentStash(kv, key);
        }
      })().catch((e) => console.warn("[qa-log] staging cleanup failed:", e));
      if (typeof context.waitUntil === "function") context.waitUntil(cleanup);
    }

    return jsonResponse({
      success: true,
      id: row.id,
      qa: row,
      persist: { status: "stored", qa_id: row.id },
      attachments: attachmentMetas.map((a) => ({
        attachment_id: a.attachment_id,
        mime: a.mime,
        caption: a.caption,
        sort_order: a.sort_order,
      })),
    });
  } catch (e) {
    return jsonResponse({ success: false, error: String(e.message || e) }, 500);
  }
}
