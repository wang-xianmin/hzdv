import assert from "node:assert/strict";
import { entityPriceMaterialReady } from "../../agent/functions/lib/official-platform-price.js";
import { buildPriceCompareInsufficientWebCtx } from "../../agent/functions/api/llm-websearch.js";
import { INSUFFICIENT_MARK_ZH } from "../../agent/functions/lib/web-intel-material-hints.js";

const usd =
  "qwen3.8-flash input $0.15 per million tokens output $0.47";
assert.equal(entityPriceMaterialReady(usd, "qwen3.8-flash"), true);

const webCtx = buildPriceCompareInsufficientWebCtx(
  {
    ok: false,
    partialMerged: { directSection: "【Qwen】snippet", searchSection: "" },
    official: { missing: ["Ling"] },
  },
  {
    replyLang: "zh",
    uiLang: "zh",
    missing: ["Ling"],
    skuAnchors: { Ling: "Ling-3.3-flash", Qwen: "qwen3.8-flash" },
  }
);
assert.ok(webCtx.includes(INSUFFICIENT_MARK_ZH));
assert.ok(webCtx.includes("缺侧官网单价"));
assert.ok(webCtx.includes("Ling-3.3-flash"));
assert.ok(!/回落 Tavily/.test(webCtx));

console.log("test_official_multi_price_gate.mjs OK");
