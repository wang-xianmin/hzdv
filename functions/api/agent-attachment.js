/**
 * GET /api/agent-attachment?key=<r2_key>&scope=chat|qa|gold&conversation_id=&qa_id=&gold_id=
 *
 * 附件读取代理（草案 R8 §11）：
 * - 强制会话（401 NO_SESSION_PHONE）+ 用户记录全链；
 * - scope=chat：会话 owner 或超管；scope=qa：QA owner / 审核岗 / 超管；scope=gold：仅审核岗 + 超管；
 * - 超管/审核岗读 QA、gold 附件写审计（action=qa_attach_read / gold_attach_read）；
 * - 支持 Range；禁公开长缓存。
 */

import { pickD1Binding, pickR2Binding } from "../lib/cloudflare-bindings.js";
import { requireAgentSession, agentSessionErrorResponse } from "../lib/agent-session.js";
import { getConversation, writeAdminAudit } from "../lib/agent-chat-store.js";
import { getEnterpriseQa } from "../lib/agent-qa-d1.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isOps(typeMask) {
  return (
    (Number(typeMask || 0) & 0x01) !== 0 || // 超管
    (Number(typeMask || 0) & 0x04) !== 0 || // 内容审核总负责
    (Number(typeMask || 0) & 0x08) !== 0 // 内容审核员
  );
}

function isSuper(typeMask) {
  return (Number(typeMask || 0) & 0x01) !== 0;
}

function isConvOpsAdmin(typeMask) {
  return (Number(typeMask || 0) & 0x03) !== 0;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  const url = new URL(request.url);
  const key = String(url.searchParams.get("key") || "").trim();
  const scope = String(url.searchParams.get("scope") || "chat").trim();
  const conversationId = String(url.searchParams.get("conversation_id") || "").trim();
  const qaId = String(url.searchParams.get("qa_id") || "").trim();
  const goldIdParam = String(url.searchParams.get("gold_id") || "").trim();
  if (!key) return jsonResponse({ success: false, error: "缺少 key" }, 400);
  if (key.indexOf("..") >= 0 || key.charAt(0) === "/") {
    return jsonResponse({ success: false, error: "非法 key" }, 400);
  }

  let session = null;
  try {
    session = await requireAgentSession(env, request, {});
  } catch (err) {
    return agentSessionErrorResponse(err);
  }

  const d1 = pickD1Binding(env);
  const r2 = pickR2Binding(env);
  if (!r2) return jsonResponse({ success: false, error: "R2 not configured" }, 503);

  const typeMask = Number(session.user.typeMask || 0);
  const ops = isOps(typeMask);
  const superAdmin = isSuper(typeMask);

  // 归属判定
  if (scope === "gold") {
    if (!ops) return jsonResponse({ success: false, error: "Forbidden" }, 403);
    if (key.indexOf("agent/gold/") !== 0) {
      return jsonResponse({ success: false, error: "非法 key" }, 400);
    }
    let goldId = goldIdParam;
    if (!goldId) {
      const rest = key.slice("agent/gold/".length);
      goldId = rest.split("/")[0] || "";
    }
    if (ops && d1) {
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "gold_attach_read",
        target_type: "qa_gold",
        target_id: goldId,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: key,
      }).catch(() => {});
    }
  } else if (scope === "qa") {
    if (!qaId) return jsonResponse({ success: false, error: "缺少 qa_id" }, 400);
    if (!d1) return jsonResponse({ success: false, error: "D1 not configured" }, 503);
    const qa = await getEnterpriseQa(d1, qaId);
    if (!qa) return jsonResponse({ success: false, error: "QA 不存在" }, 404);
    if (qa.deleted_at != null) {
      return jsonResponse({ success: false, error: "QA 已软删" }, 410);
    }
    const owned = String(qa.user_phone || "") === session.phone;
    if (!owned && !ops) return jsonResponse({ success: false, error: "Forbidden" }, 403);
    // key 必须归属该 qa_id（最终键或该 qa 的 staging 键），防跨 QA 读取
    if (
      key.indexOf(`agent/qa/${qaId}/`) !== 0 &&
      key.indexOf(`agent/qa/_stage/${qaId}/`) !== 0
    ) {
      return jsonResponse({ success: false, error: "非法 key" }, 400);
    }
    if (ops && d1) {
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "qa_attach_read",
        target_type: "qa",
        target_id: qaId,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: key,
      }).catch(() => {});
    }
  } else {
    // chat
    if (!conversationId) {
      return jsonResponse({ success: false, error: "缺少 conversation_id" }, 400);
    }
    if (!d1) return jsonResponse({ success: false, error: "D1 not configured" }, 503);
    let conv = await getConversation(d1, conversationId);
    if (!conv && isConvOpsAdmin(typeMask)) {
      conv = await getConversation(d1, conversationId, { include_deleted: true });
    }
    if (!conv) return jsonResponse({ success: false, error: "会话不存在或已删除" }, 404);
    const owned = String(conv.user_phone || "") === session.phone;
    const convOps = isConvOpsAdmin(typeMask);
    if (!owned && !convOps) {
      return jsonResponse({ success: false, error: "Forbidden" }, 403);
    }
    if (key.indexOf(`agent/chat/`) !== 0 || key.indexOf(`/${conversationId}/`) < 0) {
      return jsonResponse({ success: false, error: "非法 key" }, 400);
    }
    if (convOps && !owned && d1) {
      await writeAdminAudit(d1, {
        admin_phone: session.phone,
        action: "chat_attachment_read",
        target_type: "conversation",
        target_id: conversationId,
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: key,
      }).catch(() => {});
    }
  }

  const hasRange = request.headers.has("range");
  let object = null;
  try {
    object = await r2.get(key, hasRange ? { range: request.headers } : undefined);
  } catch (e) {
    return jsonResponse({ success: false, error: String((e && e.message) || e) }, 500);
  }
  if (!object) return jsonResponse({ success: false, error: "Not Found" }, 404);

  const headers = new Headers();
  if (typeof object.writeHttpMetadata === "function") object.writeHttpMetadata(headers);
  if (!headers.get("Content-Type")) headers.set("Content-Type", "application/octet-stream");
  headers.set("Cache-Control", "private, no-store");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Disposition", "inline");
  if (object.httpEtag) headers.set("etag", object.httpEtag);
  if (object.range) {
    headers.set("Content-Range", object.range);
    headers.set("Content-Length", String(object.range.size));
  } else {
    headers.set("Content-Length", String(object.size));
  }

  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  return new Response(object.body, { status: object.range ? 206 : 200, headers });
}
