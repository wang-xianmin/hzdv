/** 与 ai-assist.js FIX10 逻辑同步（无浏览器） */

function httpStatusFromFailurePayload(data, turn) {
  if (turn && turn.upstreamStatus != null) {
    const ts = Number(turn.upstreamStatus);
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  data = data && typeof data === "object" ? data : {};
  if (data.upstreamStatus != null) {
    const us = Number(data.upstreamStatus);
    if (Number.isFinite(us) && us > 0) return us;
  }
  if (data.status != null) {
    const st = Number(data.status);
    if (Number.isFinite(st) && st > 0) return st;
  }
  return 502;
}

function wsEventErrorPayload(data) {
  data = data && typeof data === "object" ? data : {};
  return Object.assign({}, data, {
    success: false,
    error: data.error || "ws error",
  });
}

function effectiveFailureClass(j) {
  const fc = j && j.failureClass;
  return fc != null && String(fc).trim() ? String(fc) : "unknown";
}

// 用例 1：WS error 帧带 host/model/class
const data = {
  error: "provider down",
  failureClass: "upstream_business",
  upstreamStatus: 200,
  upstreamError: { host: "openrouter.ai", status: 200, kind: "business" },
  model: { modelId: "deepseek-v4.1-flash" },
};
const j = wsEventErrorPayload(data);
if (j.model.modelId !== "deepseek-v4.1-flash") {
  throw new Error("WS error j missing model");
}
if (effectiveFailureClass(j) !== "upstream_business") {
  throw new Error("WS error j missing failureClass");
}
if (httpStatusFromFailurePayload(data, null) !== 200) {
  throw new Error("status should use upstreamStatus 200");
}

// 用例 2：缺字段不伪造
const sparse = wsEventErrorPayload({ error: "x" });
if (effectiveFailureClass(sparse) !== "unknown") {
  throw new Error("sparse must not invent failureClass");
}
if (httpStatusFromFailurePayload(sparse, null) !== 502) {
  throw new Error("sparse status fallback 502");
}

// 用例 3：poll turn 优先 upstreamStatus
const turn = { upstreamStatus: 500, failureClass: "app_error" };
if (httpStatusFromFailurePayload({ upstreamStatus: 200 }, turn) !== 500) {
  throw new Error("turn.upstreamStatus must win");
}

console.log("fix10-ws-error-meta-gate: ok");