/**
 * 聊天范围话题管理（仅超级用户，服务端强制校验）。
 * GET  /api/chat-scope-topics?phone=...          列出全部话题
 * POST /api/chat-scope-topics {phone, action, ...}
 *   action=add         { topic, keywords?, enabled? }
 *   action=update      { id, topic?, keywords?, enabled? }
 *   action=set_enabled { id, enabled }
 *   action=delete      { id }
 */
import { pickD1Binding } from "../lib/cloudflare-bindings.js";
import { assertSuperuserAccess, opsAuthErrorResponse } from "../lib/ops-auth.js";
import {
  ensureChatScopeTopicTable,
  ensureChatScopeTopicEmbeddings,
  listChatScopeTopics,
  saveChatScopeTopic,
  updateChatScopeTopic,
  setChatScopeTopicEnabled,
  deleteChatScopeTopic,
  validateChatScopeTopic,
  normalizeChatScopeKeywords,
} from "../lib/chat-scope-topics.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch (e) {
    return null;
  }
}

function requireId(body) {
  const id = String((body && body.id) || "").trim();
  if (!id || id.length > 80) throw httpError(400, "id required");
  return id;
}

function parseEnabledField(body, fallback) {
  if (!body || body.enabled === undefined || body.enabled === null || body.enabled === "") {
    return fallback;
  }
  if (body.enabled === true || body.enabled === 1 || body.enabled === "1") return 1;
  if (body.enabled === false || body.enabled === 0 || body.enabled === "0") return 0;
  throw httpError(400, "enabled must be 0 or 1");
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET" && request.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }
  const d1 = pickD1Binding(env);
  if (!d1) {
    return jsonResponse({ success: false, error: "D1 not configured" }, 500);
  }
  try {
    await ensureChatScopeTopicTable(d1);

    if (request.method === "GET") {
      const phone = new URL(request.url).searchParams.get("phone") || "";
      await assertSuperuserAccess(env, phone);
      // best-effort 补算缺失向量（旧行打开弹窗即生成），失败不影响列表返回
      await ensureChatScopeTopicEmbeddings(env, d1).catch(() => null);
      const topics = await listChatScopeTopics(d1);
      return jsonResponse({ success: true, topics });
    }

    const body = await readJsonBody(request);
    if (!body || typeof body !== "object") {
      return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
    }
    const user = await assertSuperuserAccess(env, body.phone || "");
    const action = String(body.action || "").trim();

    if (action === "add") {
      const topic = validateChatScopeTopic(body.topic);
      const keywords = normalizeChatScopeKeywords(body.keywords);
      const enabled = parseEnabledField(body, 1);
      const created = await saveChatScopeTopic(
        d1,
        {
          topic,
          keywords,
          enabled,
          created_by: user.phone,
        },
        env
      );
      return jsonResponse({ success: true, topic: created });
    }

    if (action === "update") {
      const id = requireId(body);
      const patch = {};
      if (body.topic !== undefined) patch.topic = validateChatScopeTopic(body.topic);
      if (body.keywords !== undefined) patch.keywords = normalizeChatScopeKeywords(body.keywords);
      if (body.enabled !== undefined) patch.enabled = parseEnabledField(body, 1);
      const updated = await updateChatScopeTopic(d1, id, patch, env);
      if (!updated) return jsonResponse({ success: false, error: "topic not found" }, 404);
      return jsonResponse({ success: true, topic: updated });
    }

    if (action === "set_enabled") {
      const id = requireId(body);
      if (body.enabled === undefined || body.enabled === null || body.enabled === "") {
        throw httpError(400, "enabled required");
      }
      const enabled = parseEnabledField(body, 1);
      const updated = await setChatScopeTopicEnabled(d1, id, enabled);
      if (!updated) return jsonResponse({ success: false, error: "topic not found" }, 404);
      return jsonResponse({ success: true, topic: updated });
    }

    if (action === "delete") {
      const id = requireId(body);
      const deleted = await deleteChatScopeTopic(d1, id);
      if (!deleted) return jsonResponse({ success: false, error: "topic not found" }, 404);
      return jsonResponse({ success: true, deleted: true, id });
    }

    return jsonResponse({ success: false, error: "unknown action" }, 400);
  } catch (e) {
    if (e && e.status) return opsAuthErrorResponse(e);
    console.error("[chat-scope-topics]", e);
    return jsonResponse(
      { success: false, error: String((e && e.message) || e || "error") },
      500
    );
  }
}
