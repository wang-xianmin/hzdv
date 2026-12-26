import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const {
  resolveWebIntelLevel,
  isAiModelSupplementaryQuestion,
  buildWebIntelLevel2SupplementaryQuery,
} = await import(
  join(root, "agent/functions/lib/web-intel-level.js")
);

assert.equal(resolveWebIntelLevel({}), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: null }), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 99 }), 2);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 0 }), 0);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 1 }), 1);
assert.equal(resolveWebIntelLevel({ webIntelLevel: 2 }), 2);

const hfBan = /Hugging Face|huggingface|模型卡|arXiv/i;

const planQwen = { entity: "Qwen" };
const msgPricing = "Qwen API 定价";
assert.equal(isAiModelSupplementaryQuestion(msgPricing, planQwen), false);
const qPricing = buildWebIntelLevel2SupplementaryQuery(msgPricing, planQwen);
assert.notEqual(qPricing, msgPricing);
assert.ok(!hfBan.test(qPricing), "pricing supplementary must not include HF/model card/arXiv: " + qPricing);

const planLing = { entity: "Ling" };
const msgSite = "Ling 官网";
assert.equal(isAiModelSupplementaryQuestion(msgSite, planLing), false);
const qSite = buildWebIntelLevel2SupplementaryQuery(msgSite, planLing);
assert.notEqual(qSite, msgSite);
assert.ok(!hfBan.test(qSite), "官网 supplementary must not include HF: " + qSite);

const planDual = { entity: "Ling", vendors: ["Qwen"] };
const msgBench = "Ling-1T 和 Qwen Max 编程能力";
assert.equal(isAiModelSupplementaryQuestion(msgBench, planDual), true);
const qBench = buildWebIntelLevel2SupplementaryQuery(msgBench, planDual);
assert.notEqual(qBench, msgBench);
assert.match(qBench, /Hugging Face|huggingface/i);

console.log("test_web_intel_level.mjs OK");