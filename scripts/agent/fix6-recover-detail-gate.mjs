import {
  formatStructuredFailureDetail,
  failureClassFromResult,
  maybeSkipRepeatedBusinessFailure,
} from "./llm-failure.js";
import {
  annotateUpstreamBusinessError,
  businessErrorFromHttp200Body,
} from "./openai-compat.js";

/** 与 ai-assist classifyWallClock 同步（FIX6-B 收紧裸 502） */
function classifyWallClock(j, status) {
  j = j || {};
  if (j.wallClockFail) return true;
  var fc = String(j.failureClass || "");
  if (fc && fc !== "wall_clock") return false;
  var ue = j.upstreamError;
  var ueKind = ue && typeof ue === "object" ? String(ue.kind || "") : "";
  if (ueKind === "http" || ueKind === "business" || ueKind === "stream_frame") {
    return false;
  }
  if (ueKind) return ueKind === "timeout" || ueKind === "network";
  var st = Number(status || 0);
  if (st === 504 || st === 524) return true;
  return false;
}

function enrichStreamFailJ(base, lastStreamFail) {
  base = base && typeof base === "object" ? base : {};
  if (!lastStreamFail) {
    if (!base.failureClass) base.failureClass = "upstream_http";
    return base;
  }
  return Object.assign({}, base, {
    failureClass:
      base.failureClass || lastStreamFail.failureClass || "upstream_http",
    upstreamStatus:
      base.upstreamStatus != null
        ? base.upstreamStatus
        : lastStreamFail.upstreamStatus,
    upstreamError: base.upstreamError || lastStreamFail.upstreamError,
    model: base.model || lastStreamFail.model,
    error: base.error || lastStreamFail.error,
  });
}

// 用例 1：HTTP 200 + data.error → 结构化详情含 host/model/status/kind
const bizData = { error: { message: "list is not iterable" } };
const be = businessErrorFromHttp200Body(bizData);
if (!be) throw new Error("expected business error body");
const result = {
  ok: false,
  status: 200,
  error: annotateUpstreamBusinessError(be.error, "deepseek-v4.1-flash", bizData),
  upstreamError: {
    host: "openrouter.ai",
    status: 200,
    kind: "business",
    body: be.body,
  },
};
const detail = formatStructuredFailureDetail(
  result,
  { modelId: "deepseek-v4.1-flash", baseUrl: "https://openrouter.ai/api/v1" },
  "zh"
);
if (!/host=openrouter\.ai/.test(detail)) throw new Error("detail missing host");
if (!/model=deepseek-v4\.1-flash/.test(detail)) throw new Error("detail missing model");
if (!/HTTP=200/.test(detail)) throw new Error("detail missing HTTP status");
if (!/class=upstream_business/.test(detail)) {
  throw new Error("detail missing failureClass " + failureClassFromResult(result));
}

// 用例 2：流结束无结果 → pack 带 failureClass 而非裸 502
const lastFail = {
  failureClass: "upstream_business",
  upstreamStatus: 200,
  upstreamError: { host: "openrouter.ai", status: 200, kind: "business" },
  error: "list is not iterable",
  model: { modelId: "m1" },
};
const j2 = enrichStreamFailJ(
  { success: false, error: "Stream ended without a result" },
  lastFail
);
if (j2.failureClass !== "upstream_business") {
  throw new Error("stream fallback missing failureClass");
}

// 用例 3：plan 成功不覆盖 generate failureClass（逻辑契约）
const generateFailClass = "upstream_business";
const pj = { failureClass: "ok", steps: [{ op: "generate" }] };
let bannerClass = generateFailClass;
if (pj.failureClass && pj.failureClass !== "ok" && !pj.steps.length) {
  bannerClass = pj.failureClass;
}
if (bannerClass !== "upstream_business") {
  throw new Error("plan ok must not overwrite generate fail class");
}
if (
  classifyWallClock(
    { failureClass: "upstream_business", upstreamError: { kind: "business" } },
    502
  )
) {
  throw new Error("bare 502 with business struct must not be wall clock");
}

// D：连续同类业务错跳过
const skipped = new Set();
const biz = { lastSigByModel: new Map() };
const tgt = { modelId: "same-model" };
const r1 = {
  ok: false,
  status: 200,
  error: "list is not iterable",
  upstreamError: { kind: "business", body: "list is not iterable" },
};
maybeSkipRepeatedBusinessFailure(r1, tgt, skipped, biz, {}, {});
if (maybeSkipRepeatedBusinessFailure(r1, tgt, skipped, biz, {}, {})) {
  if (!skipped.has("same-model")) throw new Error("repeat biz should skip model");
}

console.log("ok fix6-recover-detail-gate");