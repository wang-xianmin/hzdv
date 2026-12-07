/**
 * GET    /api/agent-conversations?limit=&offset=            → 我的记录（会话头列表）
 * GET    /api/agent-conversations?conversation_id=...       → 会话消息（含 attachments_json）
 * DELETE /api/agent-conversations?conversation_id=...       → 软删自己的会话（超管可 hard=1）
 *
 * 草案 R8 §12/§13：owner 恒为会话手机号（不信 query/body 的 phone）；超管全量访问必须写审计。
 */

import { pickD1Binding } from "../lib/cloudflare-bindings.js";
import { pickR2Binding } from "../lib/cloudflare-bindings.js";
import { requireAgentSession, agentSessionErrorResponse } from "../lib/agent-session.js";
import {
  ensureAgentChatTables,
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

function isSuper(typeMask) {
  return (Number(typeMask || 0) & 0x01) !== 0;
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
  const superAdmin = isSuper(typeMask);

  if (request.method === "GET") {
    if (conversationId) {
      const convs = await listConversations(d1, {
        user_phone: superAdmin && url.searchParams.get("all") === "1" ? "" : session.phone,
        limit: 1,
      });
      const mine = convs.find((c) => c.id === conversationId);
      let target = mine;
      if (!target) {
        const all = await listConversations(d1, { user_phone: "", limit: 200 });
        target = all.find((c) => c.id === conversationId) || null;
      }
      if (!target) return jsonResponse({ success: false, error: "会话不存在" }, 404);
      if (String(target.user_phone || "") !== session.phone && !superAdmin) {
        return jsonResponse({ success: false, error: "Forbidden" }, 403);
      }
      const messages = await listMessages(d1, {
        conversation_id: conversationId,
        user_phone: superAdmin ? "" : session.phone,
        limit: 300,
      });
      if (superAdmin) {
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
      return jsonResponse({
        success: true,
        conversation: target,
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

    const listAll = superAdmin && url.searchParams.get("all") === "1";
    const conversations = await listConversations(d1, {
      user_phone: listAll ? "" : session.phone,
      limit: Number(url.searchParams.get("limit")) || 20,
      offset: Number(url.searchParams.get("offset")) || 0,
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
    return jsonResponse({ success: true, conversations });
  }

  // DELETE
  if (!conversationId) {
    return jsonResponse({ success: false, error: "缺少 conversation_id" }, 400);
  }
  const convs = await listConversations(d1, { user_phone: "", limit: 500, includeDeleted: true });
  const target = convs.find((c) => c.id === conversationId);
  if (!target) return jsonResponse({ success: false, error: "会话不存在" }, 404);
  const owned = String(target.user_phone || "") === session.phone;
  if (!owned && !superAdmin) {
    return jsonResponse({ success: false, error: "Forbidden" }, 403);
  }

  const hard = superAdmin && url.searchParams.get("hard") === "1";
  if (hard) {
    const r2 = pickR2Binding(env);
    let removedKeys = 0;
    if (r2) {
      const messages = await listMessages(d1, {
        conversation_id: conversationId,
        user_phone: "",
        limit: 500,
        includeDeleted: true,
      });
      const keys = [];
      for (const m of messages) {
        for (const a of m.attachments || []) {
          if (a && a.r2_key) keys.push(String(a.r2_key));
        }
      }
      for (const k of keys) {
        try {
          await r2.delete(k);
          removedKeys++;
        } catch (e) {
          /* ignore */
        }
      }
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
