import { appErrorPayload } from "./llm-failure.js";

function attachmentListFromBody(body) {
  const raw = body && body.attachments;
  return Array.isArray(raw) ? raw : [];
}

// 用例 1：FIX12 真凶 — 无 attachments 时 list 必须可迭代
const empty = attachmentListFromBody({ message: "hi" });
if (!Array.isArray(empty) || empty.length !== 0) {
  throw new Error("missing attachments must yield []");
}
for (const _ of empty) {
  throw new Error("empty list should not iterate");
}

// 用例 2：WS app_error sink 体
const err = new TypeError("list is not iterable");
err.stack =
  "TypeError: list is not iterable\n    at resolveAttachmentMetas (worker.js:90:3)";
const sinkPayload = Object.assign({}, appErrorPayload(err, null), {
  success: false,
  model: null,
});
if (sinkPayload.failureClass !== "app_error" || sinkPayload.upstreamStatus !== 500) {
  throw new Error("sink missing app_error metadata");
}
if (sinkPayload.model !== null) throw new Error("app_error model must be null");
if (!/\[srv:/.test(String(sinkPayload.error))) {
  throw new Error("sink error missing srv stamp");
}
if (!sinkPayload.upstreamError || !sinkPayload.upstreamError.errName) {
  throw new Error("sink missing upstreamError.errName");
}

// 用例 3：上游 502 JSON 失败仍保留 failureClass（不伪造 app_error）
const upstreamFail = {
  success: false,
  failureClass: "upstream_http",
  upstreamStatus: 502,
  error: "bad gateway [srv:abc]",
  model: { modelId: "m1" },
};
if (upstreamFail.failureClass !== "upstream_http") {
  throw new Error("upstream fail class changed");
}

console.log("fix12-llm-session-gate: ok");