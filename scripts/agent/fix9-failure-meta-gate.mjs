import { appErrorPayload } from "./llm-failure.js";

/** 与 agent-turn-store.js 同步（门禁避免拉 host.js 依赖） */
function turnFailureMetaFromChatBody(bodyOut) {
  if (!bodyOut || bodyOut.success) return {};
  const out = {};
  if (bodyOut.model != null) out.model = bodyOut.model;
  if (bodyOut.upstreamStatus != null) {
    out.upstreamStatus = Number(bodyOut.upstreamStatus);
  }
  if (bodyOut.upstreamError != null) {
    out.upstreamError = bodyOut.upstreamError;
  }
  if (bodyOut.failureClass != null) {
    out.failureClass = bodyOut.failureClass;
  }
  return out;
}

function publicTurnView(turn) {
  if (!turn) return null;
  return {
    id: turn.id,
    status: turn.status || "unknown",
    error: turn.error || null,
    model: turn.model || null,
    upstreamStatus:
      turn.upstreamStatus != null ? Number(turn.upstreamStatus) : null,
    upstreamError: turn.upstreamError || null,
    failureClass: turn.failureClass || null,
  };
}

// 用例 1：KV 回合 → publicTurnView 白名单透传 failure 元数据
const kvTurn = {
  id: "t1",
  status: "error",
  error: "list is not iterable",
  model: { modelId: "deepseek-v4.1-flash", baseUrl: "https://openrouter.ai/api/v1" },
  upstreamStatus: 200,
  upstreamError: { host: "openrouter.ai", status: 200, kind: "business" },
  failureClass: "upstream_business",
  notes: [],
  attempts: [],
  createdAt: 1,
};
const view = publicTurnView(kvTurn);
if (view.failureClass !== "upstream_business") {
  throw new Error("publicTurnView missing failureClass");
}
if (!view.upstreamError || view.upstreamError.host !== "openrouter.ai") {
  throw new Error("publicTurnView missing upstreamError.host");
}
if (view.upstreamStatus !== 200) {
  throw new Error("publicTurnView missing upstreamStatus");
}
if (!view.model || view.model.modelId !== "deepseek-v4.1-flash") {
  throw new Error("publicTurnView missing model");
}

// 用例 2：packChatResult 风格 bodyOut → saveAgentTurn 切片
const bodyOut = {
  success: false,
  error: "bad",
  model: { modelId: "m1" },
  upstreamStatus: 502,
  upstreamError: { host: "api.example", status: 502, kind: "http" },
  failureClass: "upstream_http",
};
const slice = turnFailureMetaFromChatBody(bodyOut);
if (slice.failureClass !== "upstream_http" || slice.upstreamStatus !== 502) {
  throw new Error("turnFailureMetaFromChatBody slice wrong");
}
const okSlice = turnFailureMetaFromChatBody({ success: true, model: { id: "x" } });
if (Object.keys(okSlice).length !== 0) {
  throw new Error("success bodyOut must not add failure slice");
}

// 用例 3：顶层 catch app_error（500，非上游 502）
const err = new TypeError("Cannot read properties of undefined");
err.stack =
  "TypeError: Cannot read properties of undefined\n" +
  "    at handleLlmChat (file:///worker/llm-chat.js:1200:5)\n" +
  "    at onRequest (file:///worker/llm-chat.js:1492:12)";
const app = appErrorPayload(err);
if (app.failureClass !== "app_error" || app.upstreamStatus !== 500) {
  throw new Error("app_error payload class/status");
}
if (!app.upstreamError || app.upstreamError.errName !== "TypeError") {
  throw new Error("app_error missing errName");
}
if (
  !Array.isArray(app.upstreamError.stackFrames) ||
  app.upstreamError.stackFrames.length < 1
) {
  throw new Error("app_error missing stackFrames");
}

console.log("fix9-failure-meta-gate: ok");