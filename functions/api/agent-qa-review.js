/**
 * 企业问答运维：列表 / 修订 / 发布回灌 / 下架 / 附件补写
 *
 * GET  /api/agent-qa-review?phone=&view=logs|gold&status=&category=&limit=
 * POST JSON:
 *   { phone, action: "save", id, review_status?, corrected_*? }
 *   { phone, action: "publish", id, question_canonical?, question_variants?, answer_kind? }
 *   { phone, action: "unpublish", gold_id }
 *   { phone, action: "attach", id, attachments: [{attachment_id}] }   // side=a 回复侧补图
 *   { phone, action: "delete", id }
 *
 * 鉴权（草案 R8 S1.2 / §13）：会话全链（resolveSessionPhone → loadOpsUser）+
 * 审核岗/超管身份位；审核岗与超管访问写审计。
 */

import { ensureAllD1Tables } from "../lib/d1-schema.js";
import { pickD1Binding, pickR2Binding } from "../lib/cloudflare-bindings.js";
import { pickKvBinding } from "../lib/kv-binding.js";
import { buildAuditNote, deleteEnterpriseQaFully } from "../lib/qa-dedupe.js";
import {
  requireAgentSession,
  agentSessionErrorResponse,
} from "../lib/agent-session.js";
import {
  getEnterpriseQa,
  getQaGold,
  listEnterpriseQa,
  listQaGold,
  newGoldId,
  publishQaFromReview,
  restoreEnterpriseQa,
  unpublishQaGold,
  updateEnterpriseQaReview,
  updateQaAttachments,
} from "../lib/agent-qa-d1.js";
import {
  deleteQaGoldVectors,
  indexQaGold,
} from "../lib/catalog-vectorize.js";
import {
  catalogItemPublicView,
  getCatalogItem,
} from "../lib/catalog-d1.js";
import { writeAdminAudit } from "../lib/agent-chat-store.js";
import {
  ATTACH_MAX_PER_MESSAGE,
  ATTACH_SIDE_A,
  buildAttachmentMeta,
  copyAttachmentsToGold,
  getAttachmentStash,
  qaStashKey,
} from "../lib/agent-attachments.js";

/** 审核岗/超管身份位（超管 0x01 | 技术调试员 0x02 | 审核总负责 0x04 | 审核员 0x08） */
const OPS_QA_MASK = 0x01 | 0x02 | 0x04 | 0x08;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function phoneFromUrl(request) {
  return new URL(request.url).searchParams.get("phone") || "";
}

/** 会话全链 + 审核岗/超管身份位（R8 S1.2） */
async function requireOpsSession(env, request, phone) {
  const session = await requireAgentSession(env, request, { phone: phone || "" });
  const mask = Number((session.user && session.user.typeMask) || 0);
  if ((mask & OPS_QA_MASK) === 0) {
    const err = new Error("Forbidden");
    err.status = 403;
    err.code = "FORBIDDEN";
    throw err;
  }
  return session;
}

async function expandBindItems(d1, gold) {
  if (!gold || !Array.isArray(gold.bind_item_ids) || !gold.bind_item_ids.length) {
    return { ...gold, items: [] };
  }
  const items = [];
  for (const id of gold.bind_item_ids) {
    const row = await getCatalogItem(d1, id);
    if (row && Number(row.is_active) !== 0) {
      items.push(catalogItemPublicView(row));
    }
  }
  return { ...gold, items };
}

/** 附件源 key 必须是终态（N3：staging 不得发布） */
function hasStagingKey(list) {
  for (const a of list || []) {
    const key = String((a && a.r2_key) || "");
    if (key && key.indexOf("_stage") >= 0) return true;
  }
  return false;
}

export async function onRequest(context) {
  const { request, env } = context;
  const d1 = pickD1Binding(env);
  if (!d1) {
    return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  }

  if (request.method === "GET") {
    let session = null;
    try {
      session = await requireOpsSession(env, request, phoneFromUrl(request));
    } catch (e) {
      return agentSessionErrorResponse(e);
    }
    try {
      const url = new URL(request.url);
      const view = url.searchParams.get("view") || "logs";
      const limit = Number(url.searchParams.get("limit")) || 50;
      if (view === "gold") {
        const gold = await listQaGold(d1, {
          limit,
          includeInactive: url.searchParams.get("all") === "1",
        });
        const enriched = [];
        for (const g of gold) {
          enriched.push(await expandBindItems(d1, g));
        }
        // §13：审核岗/超管访问写审计
        await writeAdminAudit(d1, {
          admin_phone: session.phone,
          action: "qa_gold_list",
          target_type: "qa_gold",
          target_id: "",
          ip: request.headers.get("cf-connecting-ip") || "",
          user_agent: request.headers.get("user-agent") || "",
          note: `view=gold limit=${limit}`,
        }).catch(() => {});
        return jsonResponse({ success: true, gold: enriched });
      }
      const logs = await listEnterpriseQa(d1, {
        limit,
        review_status: url.searchParams.get("status") || "",
        category: url.searchParams.get("category") || "",
      });
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_list_all",
        target_type: "qa",
        target_id: "",
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: `view=logs limit=${limit}`,
      }).catch(() => {});
      return jsonResponse({ success: true, logs });
    } catch (e) {
      return jsonResponse({ success: false, error: String(e.message || e) }, 400);
    }
  }

  if (request.method !== "POST" && request.method !== "PATCH") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
  }

  let session = null;
  try {
    session = await requireOpsSession(env, request, body.phone || "");
  } catch (e) {
    return agentSessionErrorResponse(e);
  }

  const action = String(body.action || "").trim();
  const kv = pickKvBinding(env);
  const r2 = pickR2Binding(env);

  try {
    if (action === "save") {
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      const qa = await updateEnterpriseQaReview(d1, id, {
        review_status: body.review_status || body.reviewStatus,
        review_focus: body.review_focus != null ? body.review_focus : body.reviewFocus,
        review_note: body.review_note != null ? body.review_note : body.reviewNote,
        corrected_category:
          body.corrected_category != null
            ? body.corrected_category
            : body.correctedCategory,
        corrected_reply:
          body.corrected_reply != null
            ? body.corrected_reply
            : body.correctedReply,
        corrected_hit_ids:
          body.corrected_hit_ids != null
            ? body.corrected_hit_ids
            : body.correctedHitIds,
      });
      return jsonResponse({ success: true, qa });
    }

    if (action === "attach") {
      // side=a：回复侧补图（QA 行必须存在且 pending；owner-or-ops）
      const id = String(body.id || body.qa_id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      const qa = await getEnterpriseQa(d1, id);
      if (!qa) return jsonResponse({ success: false, error: "未找到" }, 404);
      const status = String(qa.review_status || "pending");
      if (status === "published") {
        return jsonResponse(
          { success: false, error: "已发布的 QA 不可再补附件", code: "QA_PUBLISHED_FORBID_ATTACH" },
          403
        );
      }
      if (status !== "pending") {
        return jsonResponse(
          { success: false, error: "仅 pending 的 QA 可补附件", code: "QA_NOT_PENDING_FORBID_ATTACH" },
          403
        );
      }
      const list = Array.isArray(body.attachments) ? body.attachments : [];
      if (list.length > ATTACH_MAX_PER_MESSAGE) {
        return jsonResponse(
          { success: false, error: `最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`, code: "ATTACH_LIMIT_EXCEEDED" },
          400
        );
      }
      const metas = [];
      for (const item of list) {
        const aid = String((item && item.attachment_id) || "");
        if (!aid) continue;
        const rec = await getAttachmentStash(kv, qaStashKey(id, ATTACH_SIDE_A, aid));
        if (!rec) {
          return jsonResponse(
            { success: false, error: "附件已失效", code: "ATTACH_STASH_MISSING" },
            400
          );
        }
        if (rec.ephemeral === true) {
          return jsonResponse(
            { success: false, error: "临时附件不可晋升", code: "ATTACH_EPHEMERAL_REJECTED" },
            400
          );
        }
        if (String(rec.owner || "") && String(rec.owner) !== session.phone) {
          const isOps = (session.user.typeMask & 0x01) !== 0;
          if (!isOps) {
            return jsonResponse(
              { success: false, error: "无权操作该 QA", code: "QA_FORBIDDEN" },
              403
            );
          }
        }
        metas.push(buildAttachmentMeta(rec));
      }
      const merged = (qa.reply_attachments || []).concat(metas);
      if (merged.length > ATTACH_MAX_PER_MESSAGE) {
        return jsonResponse(
          {
            success: false,
            error: `合并后最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`,
            code: "ATTACH_LIMIT_EXCEEDED",
          },
          400
        );
      }
      const updated = await updateQaAttachments(d1, id, { reply_attachments: merged });
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_attach_reply",
        target_type: "qa",
        target_id: id,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: `count=${merged.length}`,
      }).catch(() => {});
      return jsonResponse({ success: true, qa: updated });
    }

    if (action === "publish") {
      try {
        await ensureAllD1Tables(d1);
      } catch (e) {
        return jsonResponse({ success: false, error: String(e.message || e) }, 500);
      }
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      // 先确保有纠正内容：若 body 带纠正字段，先 save
      if (
        body.corrected_reply != null ||
        body.corrected_hit_ids != null ||
        body.corrected_category != null ||
        body.review_status
      ) {
        await updateEnterpriseQaReview(d1, id, {
          review_status: body.review_status || "bad",
          corrected_category: body.corrected_category || body.correctedCategory,
          corrected_reply: body.corrected_reply || body.correctedReply,
          corrected_hit_ids: body.corrected_hit_ids || body.correctedHitIds,
          review_note: body.review_note || body.reviewNote,
        });
      }

      const qa = await getEnterpriseQa(d1, id);
      if (!qa) return jsonResponse({ success: false, error: "未找到" }, 404);

      // N3：gold 只引用终态 QA 附件（staging 不得发布）
      if (
        hasStagingKey(qa.question_attachments) ||
        hasStagingKey(qa.reply_attachments)
      ) {
        return jsonResponse(
          {
            success: false,
            error: "附件仍处于 staging 状态，无法发布",
            code: "QA_ATTACH_NOT_FINAL",
          },
          400
        );
      }

      // 预生成 gold id（R2 复制必须先于 gold 行落库；Q3 幂等 key）
      const goldId =
        String(qa.published_gold_id || "").trim() || newGoldId();

      // R2 复制：final qa → gold（失败则中止，不写 gold 附件引用；M3）
      let goldQuestion = qa.question_attachments || [];
      let goldReply = qa.reply_attachments || [];
      const failGoldCopy = () =>
        jsonResponse(
          {
            success: false,
            error: "附件复制到标准答失败，已中止发布",
            code: "GOLD_ATTACH_COPY_FAILED",
          },
          400
        );
      const goldCopyOk = (source, copied) => {
        const need = (source || []).filter((a) => a && String(a.r2_key || "").trim());
        if (!need.length) return true;
        if ((copied || []).length !== need.length) return false;
        const prefix = `agent/gold/${goldId}/`;
        for (const c of copied || []) {
          if (String((c && c.r2_key) || "").indexOf(prefix) !== 0) return false;
        }
        return true;
      };
      const needCopy =
        goldQuestion.some((a) => a && String(a.r2_key || "").trim()) ||
        goldReply.some((a) => a && String(a.r2_key || "").trim());
      if (needCopy) {
        if (!r2) return failGoldCopy();
        try {
          const qCopied = await copyAttachmentsToGold(r2, goldQuestion, goldId);
          const rCopied = await copyAttachmentsToGold(r2, goldReply, goldId);
          if (!goldCopyOk(goldQuestion, qCopied) || !goldCopyOk(goldReply, rCopied)) {
            return failGoldCopy();
          }
          goldQuestion = qCopied;
          goldReply = rCopied;
        } catch (e) {
          console.error("[qa-review] gold copy failed:", e);
          return failGoldCopy();
        }
      }

      const gold = await publishQaFromReview(d1, id, {
        gold_id: goldId,
        question_canonical: body.question_canonical || body.questionCanonical,
        question_variants: body.question_variants || body.questionVariants,
        answer_kind: body.answer_kind || body.answerKind,
        question_attachments: goldQuestion,
        reply_attachments: goldReply,
      });
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_publish",
        target_type: "qa",
        target_id: id,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: `gold_id=${goldId}`,
      }).catch(() => {});
      let vector = null;
      try {
        vector = await indexQaGold(env, gold);
      } catch (ve) {
        return jsonResponse({
          success: true,
          gold,
          vector_error: String((ve && ve.message) || ve),
          warning: "已写入标准答表，但向量回灌失败",
        });
      }
      return jsonResponse({ success: true, gold, vector });
    }

    if (action === "unpublish") {
      const goldId = String(body.gold_id || body.goldId || body.id || "").trim();
      if (!goldId) {
        return jsonResponse({ success: false, error: "缺少 gold_id" }, 400);
      }
      const before = await getQaGold(d1, goldId);
      const gold = await unpublishQaGold(d1, goldId);
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_unpublish",
        target_type: "qa_gold",
        target_id: goldId,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: "",
      }).catch(() => {});
      let vector = null;
      if (before) {
        try {
          vector = await deleteQaGoldVectors(env, before);
        } catch (ve) {
          vector = { error: String((ve && ve.message) || ve) };
        }
      }
      return jsonResponse({ success: true, gold, vector });
    }

    if (action === "restore") {
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      if ((session.user.typeMask & 0x01) === 0) {
        return jsonResponse({ success: false, error: "Forbidden" }, 403);
      }
      try {
        const qa = await restoreEnterpriseQa(d1, id);
        await writeAdminAudit(d1, {
          admin_phone: session.phone,
          action: "qa_restore",
          target_type: "qa",
          target_id: id,
          ip: request.headers.get("cf-connecting-ip") || "",
          user_agent: request.headers.get("user-agent") || "",
          note: "retention_soft_delete_restore",
        }).catch(() => {});
        return jsonResponse({ success: true, qa });
      } catch (e) {
        return jsonResponse({ success: false, error: String(e.message || e) }, 400);
      }
    }

    if (action === "delete") {
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      const result = await deleteEnterpriseQaFully(env, d1, kv, id);
      const auditNote = buildAuditNote({
        ok: !!result.deleted,
        error: result.error || (result.deleted ? "" : "未找到"),
        gold_deleted: result.gold_deleted,
        r2_deleted: result.r2_deleted,
        r2_failed: result.r2_failed,
        vector_errors: result.vector_errors,
        errors: result.errors,
      });
      if (result.error && !result.deleted) {
        await writeAdminAudit(d1, {
          admin_phone: session.phone,
          action: "qa_delete",
          target_type: "qa",
          target_id: id,
          ip: request.headers.get("cf-connecting-ip") || "",
          user_agent: request.headers.get("user-agent") || "",
          note: auditNote,
        }).catch(() => {});
        return jsonResponse({ success: false, error: result.error, ...result }, 500);
      }
      if (!result.deleted) {
        await writeAdminAudit(d1, {
          admin_phone: session.phone,
          action: "qa_delete",
          target_type: "qa",
          target_id: id,
          ip: request.headers.get("cf-connecting-ip") || "",
          user_agent: request.headers.get("user-agent") || "",
          note: auditNote,
        }).catch(() => {});
        return jsonResponse({ success: false, error: "未找到" }, 404);
      }
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_delete",
        target_type: "qa",
        target_id: id,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: auditNote,
      }).catch(() => {});
      return jsonResponse({ success: true, ...result });
    }

    if (action === "get") {
      const id = String(body.id || "").trim();
      if (!id) return jsonResponse({ success: false, error: "缺少 id" }, 400);
      const qa = await getEnterpriseQa(d1, id);
      if (!qa) return jsonResponse({ success: false, error: "未找到" }, 404);
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_get_any",
        target_type: "qa",
        target_id: id,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: "",
      }).catch(() => {});
      return jsonResponse({ success: true, qa });
    }

    return jsonResponse({ success: false, error: "未知 action" }, 400);
  } catch (e) {
    return jsonResponse({ success: false, error: String(e.message || e) }, 400);
  }
}
