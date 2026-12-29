import assert from "node:assert/strict";
import {
  entityPriceMaterialReady,
  fitSectionAroundSkuAnchor,
} from "../../agent/functions/lib/official-platform-price.js";
import { buildPriceCompareInsufficientWebCtx } from "../../agent/functions/api/llm-websearch.js";
import { INSUFFICIENT_MARK_ZH } from "../../agent/functions/lib/web-intel-material-hints.js";
import {
  joinWebCtxSections,
  WEB_CTX_SECTION_JOIN,
  assemblePriceCompareWebCtxFromParts,
  assembleWebCtxHardCap,
} from "../../agent/functions/lib/official-web-ctx.js";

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

assert.equal(WEB_CTX_SECTION_JOIN.length, 2);
assert.equal(WEB_CTX_SECTION_JOIN.charCodeAt(0), 10);
assert.equal(WEB_CTX_SECTION_JOIN.charCodeAt(1), 10);

const simple = ["a", "b"];
assert.equal(
  joinWebCtxSections(simple),
  assembleWebCtxHardCap(simple, 3500)
);

const padQ = "a".repeat(3400);
const padL = "b".repeat(3400);
const qwenBlock =
  "【Qwen】\n" + padQ + " qwen3.8-flash $0.15 per million tokens";
const lingBlock =
  "【Ling】\n" + padL + " Ling-3.3-flash $0.28 per million tokens";
const webCtxHard = assemblePriceCompareWebCtxFromParts({
  reservedPrefix: "",
  directParts: [
    { entity: "Qwen", section: qwenBlock },
    { entity: "Ling", section: lingBlock },
  ],
  searchSection: "【官网搜索】\n" + "s".repeat(800),
  skuAnchorsByEntity: {
    Qwen: "qwen3.8-flash",
    Ling: "Ling-3.3-flash",
  },
  cap: 3500,
  fitSectionAroundSkuAnchor,
});
assert.ok(webCtxHard.length <= 3500, "rev16_hardcap_success_search len");
assert.ok(webCtxHard.includes("qwen3.8-flash"), "rev16 qwen anchor");
assert.ok(webCtxHard.includes("Ling-3.3-flash"), "rev16 ling anchor");
const lingBlockInHard = webCtxHard.match(/【Ling】[\s\S]*/)[0];
assert.ok(
  entityPriceMaterialReady(lingBlockInHard, "Ling-3.3-flash"),
  "rev19 ling block ready"
);

const webCtxIns = buildPriceCompareInsufficientWebCtx(
  {
    ok: false,
    partialMerged: {
      directSection: qwenBlock + "\n\n" + lingBlock,
      searchSection: "【官网搜索】\n" + "s".repeat(800),
    },
    official: { missing: ["Ling"] },
  },
  {
    replyLang: "zh",
    uiLang: "zh",
    missing: ["Ling"],
    skuAnchors: { Ling: "Ling-3.3-flash", Qwen: "qwen3.8-flash" },
  }
);
assert.ok(webCtxIns.includes(INSUFFICIENT_MARK_ZH), "rev22 insufficient mark");
assert.ok(webCtxIns.length <= 3500, "rev22_hardcap_insufficient_search len");
const lingBlockInIns = webCtxIns.match(/【Ling】[\s\S]*/)[0];
assert.ok(
  entityPriceMaterialReady(lingBlockInIns, "Ling-3.3-flash"),
  "rev22 ling ready same case"
);



import { buildWebCtxFromParts } from "../../agent/functions/lib/official-web-run.js";
import {
  officialSubrequestsExhausted,
  bumpSubrequests,
  MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY,
} from "../../agent/functions/lib/official-subrequest.js";

// Success path via buildWebCtxFromParts (same as executeOfficialMulti)
const prodWebCtx = buildWebCtxFromParts(
  {
    directSection: qwenBlock + "\n\n" + lingBlock,
    searchSection: "【官网搜索】\n" + "s".repeat(800),
  },
  null,
  "zh",
  "zh",
  {
    priceCompare: true,
    skuAnchorsByEntity: {
      Qwen: "qwen3.8-flash",
      Ling: "Ling-3.3-flash",
    },
    directPartsByEntity: [
      { entity: "Qwen", section: qwenBlock },
      { entity: "Ling", section: lingBlock },
    ],
  }
);
assert.ok(prodWebCtx.length <= 3500, "buildWebCtxFromParts production len");
const prodLing = prodWebCtx.match(/【Ling】[\s\S]*/)[0];
assert.ok(
  entityPriceMaterialReady(prodLing, "Ling-3.3-flash"),
  "buildWebCtxFromParts production ling ready"
);

const sr = { subrequestCount: 0 };
while (sr.subrequestCount < MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY) {
  bumpSubrequests(sr, 1);
}
assert.ok(officialSubrequestsExhausted(sr), "subrequest gate at 42");


console.log("test_official_multi_price_gate.mjs OK");