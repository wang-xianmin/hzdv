import { publicBuildStamp, SRV_BUILD_STAMP_DEFAULT } from "./build-stamp.js";
import {
  formatGenerateStartNote,
  formatGenerateHeartbeatNote,
  createGenerateHeartbeat,
  GEN_HEARTBEAT_MAX,
} from "./generate-observe.js";

const build = publicBuildStamp(null);
if (build !== SRV_BUILD_STAMP_DEFAULT) {
  throw new Error("unexpected build stamp");
}

const start = formatGenerateStartNote("nemotron-free", true, 95000, 60000, "zh");
if (!/⑥ 生成 → nemotron-free/.test(start)) {
  throw new Error("start note format");
}
if (!/via proxy/.test(start)) {
  throw new Error("start note via proxy");
}

const hb = formatGenerateHeartbeatNote(30, "m1", "zh");
if (!/已 30s · 模型 m1/.test(hb)) {
  throw new Error("heartbeat note format");
}

if (typeof createGenerateHeartbeat !== "function") {
  throw new Error("createGenerateHeartbeat missing");
}

// mock 慢上游：stream 层 deadline/异常须发 done|error（见 llm-chat beginStreamTransport）
if (GEN_HEARTBEAT_MAX !== 6) {
  throw new Error("heartbeat max");
}

console.log("fix14-generate-observe-gate: ok build=" + build);