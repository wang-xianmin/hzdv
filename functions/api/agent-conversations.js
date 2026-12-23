/**
 * GET    /api/agent-conversations?limit=&offset=            → 我的记录（会话头列表）
 * GET    /api/agent-conversations?conversation_id=...       → 会话消息（含 attachments_json）
 * DELETE /api/agent-conversations?conversation_id=...       → 软删自己的会话（运维可 hard=1）
 *
 * 草案 R8 §12/§13：owner 恒为会话手机号（不信 query/body 的 phone）；运维全量访问必须写审计。
 */

import { pickD1Binding } from "../lib/cloudflare-bindings.js";
import { pickR2Binding } from "../lib/cloudflare-bindings.js";
import { requireAgentSession, agentSessionErrorResponse } from "../lib/agent-session.js";
import {
  ensureAgentChatTables,
  getConversation,
  hardDeleteConversation,
  listConversations,
  listMessages,
  softDeleteConversation,
  writeAdminAudit,
} from "../lib/agent-chat-store.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/** 超管 | 技术调试员（与 assertOpsAccess / MASK_OPS_FULL 一致） */
export function isConvOpsAdmin(typeMask) {
  return (Number(typeMask || 0) & 0x03) !== 0;
}

export function maskPhone(phone) {
  const d = String(phone || "").replace(/\D/g, "");
  if (d.length < 7) return "***";
  return d.slice(0, 3) + "****" + d.slice(-4);
}

/** 非运维带 all=1 时忽略，仍只列本人 */
export function resolveOpsListAll(typeMask, allParam) {
  return allParam === "1" && isConvOpsAdmin(typeMask);
}

export function resolveListQuery(typeMask, searchParams) {
  const sp = searchParams || new URLSearchParams();
  const listAll = resolveOpsListAll(typeMask, sp.get("all"));
  const filterPhone = listAll
    ? String(sp.get("user_phone") || "").replace(/\D/g, "")
    : "";
  const includeDeleted = listAll && sp.get("include_deleted") === "1";
  return { listAll, filterPhone, includeDeleted };
}

export function canAccessConversation(sessionPhone, ownerPhone, typeMask) {
  const owned = String(ownerPhone || "") === String(sessionPhone || "");
  return owned || isConvOpsAdmin(typeMask);
}

export function conversationForOpsList(conv) {
  if (!conv) return conv;
  return {
    id: conv.id,
    masked_phone: maskPhone(conv.user_phone),
    gate: conv.gate,
    title: conv.title,
    message_count: conv.message_count,
    last_message_at: conv.last_message_at,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    status: conv.status,
    deleted_at: conv.deleted_at,
  };
}

async function collectR2Keys(r2, prefixes) {
  const keys = [];
  for (const prefix of prefixes) {
    let cursor = "";
    for (let i = 0; i < 20; i++) {
      const opts = { prefix, limit: 500 };
      if (cursor) opts.cursor = cursor;
      let page = null;
      try {
        page = await r2.list(opts);
      } catch (e) {
        break;
      }
      for (const obj of (page && page.objects) || []) {
        keys.push(String(obj.key || ""));
      }
      if (!page || !page.truncated) break;
      cursor = String(page.cursor || "");
      if (!cursor) break;
    }
  }
  return keys;
}

async function purgeChatR2ForConversation(r2, conversationId) {
  if (!r2 || !conversationId) return 0;
  const needle = `/${String(conversationId)}/`;
  const keys = await collectR2Keys(r2, ["agent/chat/"]);
  let removed = 0;
  for (const k of keys) {
    if (k.indexOf(needle) < 0) continue;
    try {
      await r2.delete(k);
      removed++;
    } catch (e) {
      /* ignore */
    }
  }
  return removed;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET" && request.method !== "DELETE") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let session = null;
  try {
    session = await requireAgentSession(env, request, {});
  } catch (err) {
    return agentSessionErrorResponse(err);
  }

  const d1 = pickD1Binding(env);
  if (!d1) return jsonResponse({ success: false, error: "D1 not configured" }, 503);
  try {
    await ensureAgentChatTables(d1);
  } catch (e) {
    return jsonResponse({ success: false, error: String((e && e.message) || e) }, 500);
  }

  const url = new URL(request.url);
  const conversationId = String(url.searchParams.get("conversation_id") || "").trim();
  const typeMask = Number(session.user.typeMask || 0);
  const convOps = isConvOpsAdmin(typeMask);

  if (request.method === "GET") {
    if (conversationId) {
      let target = await getConversation(d1, conversationId, {});
      if (!target && convOps) {
        target = await getConversation(d1, conversationId, { include_deleted: true });
      }
      if (!target) return jsonResponse({ success: false, error: "会话不存在" }, 404);
      if (!canAccessConversation(session.phone, target.user_phone, typeMask)) {
        return jsonResponse({ success: false, error: "Forbidden" }, 403);
      }
      const owned = String(target.user_phone || "") === session.phone;
      const messages = await listMessages(d1, {
        conversation_id: conversationId,
        user_phone: convOps && !owned ? "" : session.phone,
        limit: 300,
        includeDeleted: target.status === "deleted",
      });
      if (convOps && !owned) {
        await writeAdminAudit(d1, {
          admin_phone: session.phone,
          action: "conversation_read",
          target_type: "conversation",
          target_id: conversationId,
          ip: request.headers.get("cf-connecting-ip") || "",
          user_agent: request.headers.get("user-agent") || "",
          note: "",
        }).catch(() => {});
      }
      const convOut = { ...target };
      delete convOut.session_id;
      return jsonResponse({
        success: true,
        conversation: convOut,
        messages: messages.map((m) => ({
          id: m.id,
          role: m.role,
          content_text: m.content_text,
          attachments: m.attachments,
          model_badge: m.model_badge,
          created_at: m.created_at,
        })),
      });
    }

    const { listAll, filterPhone, includeDeleted } = resolveListQuery(
      typeMask,
      url.searchParams
    );
    const conversations = await listConversations(d1, {
      user_phone: listAll ? filterPhone : session.phone,
      limit: Number(url.searchParams.get("limit")) || 20,
      offset: Number(url.searchParams.get("offset")) || 0,
      includeDeleted: includeDeleted,
    });
    if (listAll) {
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "conversation_list_all",
        target_type: "conversation",
        target_id: "",
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: String(url.searchParams.get("limit") || 20),
      }).catch(() => {});
    }
    const out = listAll
      ? conversations.map(conversationForOpsList)
      : conversations;
    return jsonResponse({ success: true, conversations: out });
  }

  // DELETE
  if (!conversationId) {
    return jsonResponse({ success: false, error: "缺少 conversation_id" }, 400);
  }
  const target = await getConversation(d1, conversationId, { include_deleted: true });
  if (!target) return jsonResponse({ success: false, error: "会话不存在" }, 404);
  const owned = String(target.user_phone || "") === session.phone;
  if (!owned && !convOps) {
    return jsonResponse({ success: false, error: "Forbidden" }, 403);
  }

  const hard = convOps && url.searchParams.get("hard") === "1";
  if (hard) {
    if (!convOps) {
      return jsonResponse({ success: false, error: "Forbidden" }, 403);
    }
    const r2 = pickR2Binding(env);
    let removedKeys = 0;
    if (r2) {
      removedKeys = await purgeChatR2ForConversation(r2, conversationId);
    }
    const changed = await hardDeleteConversation(d1, conversationId);
    await writeAdminAudit(d1, {
      admin_phone: session.phone,
      action: "conversation_hard_delete",
      target_type: "conversation",
      target_id: conversationId,
      ip: request.headers.get("cf-connecting-ip") || "",
      user_agent: request.headers.get("user-agent") || "",
      note: `r2_removed=${removedKeys}`,
    }).catch(() => {});
    return jsonResponse({ success: true, deleted: changed, r2_removed: removedKeys });
  }

  const changed = await softDeleteConversation(d1, conversationId);
  await writeAdminAudit(d1, {
    admin_phone: session.phone,
    action: owned ? "conversation_soft_delete" : "conversation_soft_delete_admin",
    target_type: "conversation",
    target_id: conversationId,
    ip: request.headers.get("cf-connecting-ip") || "",
    user_agent: request.headers.get("user-agent") || "",
    note: "",
  }).catch(() => {});
  return jsonResponse({ success: true, deleted: changed });
}