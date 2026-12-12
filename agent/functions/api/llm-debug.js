/**
 * GET /api/llm-debug?turnId=...
 * Header: X-Maintenance-Secret
 */

import {
  isMaintenanceAuthorized,
  readLlmDebugLog,
  readMaintenanceSecret,
} from "../lib/llm-debug-log.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  const secret = readMaintenanceSecret(request);
  if (!isMaintenanceAuthorized(env, secret)) {
    return jsonResponse({ success: false, error: "Unauthorized" }, 401);
  }

  let turnId = "";
  try {
    const url = new URL(request.url);
    turnId = String(url.searchParams.get("turnId") || "").trim();
  } catch (e) {
    turnId = "";
  }
  if (!turnId) {
    return jsonResponse(
      { success: false, error: "缺少 turnId 查询参数" },
      400
    );
  }

  const events = await readLlmDebugLog(env, turnId);
  return jsonResponse({
    success: true,
    turnId,
    count: events.length,
    events,
  });
}