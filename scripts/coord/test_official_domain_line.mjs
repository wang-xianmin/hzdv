import assert from "node:assert/strict";
import {
  assembleWebCtxHardCap,
  formatOfficialDomainLine,
  formatOfficialNoDirectDisclaimer,
  formatOfficialSearchSection,
  filterOfficialSearchPacks,
  WEB_CTX_HARD_CAP,
  balanceOfficialWebCtxSections,
} from "../../agent/functions/lib/official-web-ctx.js";
import { buildWebCtxFromParts } from "../../agent/functions/lib/official-web-run.js";

assert.match(formatOfficialDomainLine("OpenAI.com", "zh"), /官网域：openai\.com/);
assert.ok(formatOfficialNoDirectDisclaimer("zh").includes("【材料说明】"));

const offPack = {
  ok: true,
  results: [
    { title: "ok", url: "https://www.openai.com/x", content: "c1" },
    { title: "bad", url: "https://smzdm.com/p", content: "c2" },
  ],
};
const filtered = filterOfficialSearchPacks([offPack], "openai.com");
assert.equal(filtered.dropped, 1);
assert.equal(filtered.packs[0].results.length, 1);

const domainLine = formatOfficialDomainLine("openai.com", "zh");
const disclaimer = formatOfficialNoDirectDisclaimer("zh");
let searchSection = formatOfficialSearchSection([offPack], "zh", "openai.com");
searchSection = disclaimer + "\n\n" + domainLine + "\n\n" + searchSection;
assert.match(searchSection, /官网域：openai\.com/);
assert.match(searchSection, /【材料说明】/);
assert.ok(!searchSection.includes("smzdm.com"));

const longBody = "x".repeat(12000);
const bigPack = {
  ok: true,
  results: [{ title: "t", url: "https://openai.com/p", content: longBody }],
};
let bigSearch = formatOfficialSearchSection([bigPack], "zh", "openai.com");
bigSearch = disclaimer + "\n\n" + domainLine + "\n\n" + bigSearch;
const balanced = balanceOfficialWebCtxSections("", bigSearch);
const webCtx = buildWebCtxFromParts(
  { directSection: "", searchSection: balanced.searchSection },
  null,
  "zh",
  "zh"
);
assert.ok(webCtx.length <= WEB_CTX_HARD_CAP);
assert.match(webCtx.slice(0, 500), /官网域：openai\.com/);

const prefixChunk = assembleWebCtxHardCap([disclaimer + "\n\n" + domainLine], 400);
assert.match(prefixChunk, /官网域：openai\.com/);

console.log("test_official_domain_line.mjs OK");