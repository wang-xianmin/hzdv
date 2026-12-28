import assert from "node:assert/strict";
import { resolveAuthoritativeNamedSku } from "../../agent/functions/lib/web-intel-material-hints.js";
import { buildWebMaterialRules } from "../../agent/functions/api/llm-chat.js";

const webCtx = `【官网直查】
URL: https://seriesx.example/
SeriesX3-Max old post body
---
URL: https://seriesx.example/
SeriesX4-Max hero on homepage
【官网搜索】
URL: https://seriesx.example/s
`;
const r = resolveAuthoritativeNamedSku({
  message: "SeriesX flagship?",
  entity: "SeriesX",
  webCtx,
});
assert.ok(r.allow, r.reason);
assert.match(r.chosenSku, /4/i);

const rules = buildWebMaterialRules("zh", {
  message: "SeriesX 旗舰？",
  entity: "SeriesX",
  webCtx,
});
assert.ok(rules.includes("7c′"));
assert.ok(rules.includes("7h"));

console.log("test_authoritative_sku_with_direct.mjs OK");
