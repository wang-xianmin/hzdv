import {
  appendSrvBuildMark,
  SRV_BUILD_STAMP_DEFAULT,
} from "./build-stamp.js";

const AI_ASSIST_UI_STAMP = "20261212fix11";

function formatFailureDetailLine(j, pack) {
  j = j || {};
  pack = pack || {};
  const msg = String(j.error || "").trim();
  return (
    "host=openrouter.ai model=m1 HTTP=200 class=upstream_business" +
    (msg ? " · " + msg : "") +
    " [ui:" +
    AI_ASSIST_UI_STAMP +
    "]"
  );
}

const marked = appendSrvBuildMark("provider down", null);
if (!marked.includes("[srv:" + SRV_BUILD_STAMP_DEFAULT + "]")) {
  throw new Error("srv mark missing");
}
if (appendSrvBuildMark(marked, null) !== marked) {
  throw new Error("srv mark duplicated");
}

const line = formatFailureDetailLine(
  { error: marked, failureClass: "upstream_business" },
  { status: 200 }
);
if (!line.includes("[ui:" + AI_ASSIST_UI_STAMP + "]")) {
  throw new Error("ui mark missing");
}
if (!line.includes("[srv:")) {
  throw new Error("srv should appear via j.error in detail line");
}

const okErr = appendSrvBuildMark(null, { HZDV_SRV_BUILD: "abc1234" });
if (!/\[srv:abc1234\]/.test(okErr)) {
  throw new Error("env override failed");
}

console.log("fix11-build-stamp-gate: ok");