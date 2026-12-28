import assert from "node:assert/strict";
import { resolveAuthoritativeNamedSku } from "../../agent/functions/lib/web-intel-material-hints.js";

const lingCtx = `【官网直查】
Ling-1T has been deprecated 下架 since 2026-06-15.
Current Ling-3.3-flash is available for API.
`;
const ling = resolveAuthoritativeNamedSku({
  message: "Ling 旗舰？",
  entity: "Ling",
  webCtx: lingCtx,
});
assert.ok(ling.allow, ling.reason);
assert.match(ling.chosenSku, /3\.3/i);
assert.ok(!/1T/i.test(ling.chosenSku));

const qwenCtx = `【官网搜索】
SeriesQ4-Max and SeriesQ3.8-flash on the same pricing row.
`;
const qwen = resolveAuthoritativeNamedSku({
  message: "SeriesQ flagship?",
  entity: "SeriesQ",
  webCtx: qwenCtx,
});
assert.ok(qwen.allow);
assert.match(qwen.chosenSku, /Max/i);

console.log("test_authoritative_sku_deprecated.mjs OK");
