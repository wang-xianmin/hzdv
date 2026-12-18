import assert from "node:assert/strict";
import {
  WebsearchBudget,
  runOfficialWebPath,
  officialStepTimeoutMs,
  GENERAL_FALLBACK_RESERVE_MS,
  OFFICIAL_MIN_STEP_MS,
} from "../../agent/functions/lib/official-web-run.js";
import { clampWebCtx, buildOfficialWebPack, WEB_CTX_HARD_CAP } from "../../agent/functions/lib/official-web-ctx.js";
import { buildWebCtxFromParts } from "../../agent/functions/lib/official-web-run.js";

const budget = new WebsearchBudget(28000);
const notes = [];

const empty = await runOfficialWebPath(
  {},
  { strategy: "official", official_domain: "", entity: "", queries: [] },
  { budget, notes, uiLang: "zh" }
);
assert.equal(empty.ok, false);
assert.equal(empty.official.fallback, true);

const fakeBudget = {
  deadline: Date.now() + 5000,
  remaining() {
    return Math.max(0, this.deadline - Date.now());
  },
};
const tmoNoMaterial = officialStepTimeoutMs(fakeBudget, false, 8000);
assert.ok(tmoNoMaterial <= 5000 - GENERAL_FALLBACK_RESERVE_MS + 100);
assert.ok(tmoNoMaterial >= OFFICIAL_MIN_STEP_MS || tmoNoMaterial === 0);

const direct = {
  ok: true,
  url: "https://docs.example.com/p",
  fetchedAt: 1,
  text: "body",
};
const sp = {
  ok: true,
  results: [{ title: "t", url: "https://docs.example.com/s", content: "c" }],
};
const webCtx = buildWebCtxFromParts(
  { directSection: "【官网直查】x", searchSection: "【官网搜索】y" },
  null,
  "zh",
  "zh"
);
const webPack = buildOfficialWebPack(direct, [sp]);
assert.ok(clampWebCtx(webCtx).length <= WEB_CTX_HARD_CAP);
assert.ok(webPack.results.length <= 8);

console.log("test_official_web_run.mjs OK");