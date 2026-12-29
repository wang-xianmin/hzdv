import assert from "node:assert/strict";
import {
  linkHasOfficialPricePath,
  pickPriceFollowHref,
  mapSkuAnchorByPlanEntity,
  entityPriceMaterialReady,
  mergeSkuPriceExcerpt,
  shouldSkipTrimForPriceMaterial,
  isDisqualifiedPlatformTotalPriceLink,
} from "../../agent/functions/lib/official-platform-price.js";

const billingHref =
  "https://help.example-docs/zh/model-studio/billing-for-model-studio";

assert.equal(linkHasOfficialPricePath(billingHref), true);
assert.equal(
  linkHasOfficialPricePath("https://x.example/pricing/page"),
  true
);
assert.equal(
  linkHasOfficialPricePath("https://x.example/docs/billing-for-foo"),
  true
);

const msg =
  "Ling-3.3-flash 和 qwen3.8-flash 相比哪个更贵？帮我查官网定价";
const anchors = mapSkuAnchorByPlanEntity(msg, [
  { entity: "Ling" },
  { entity: "Qwen" },
]);
assert.equal(anchors.Ling, "Ling-3.3-flash");
assert.equal(anchors.Qwen, "qwen3.8-flash");

const landing = "aliyun.com";
const links = [];
for (let i = 0; i < 5; i++) {
  links.push({
    href: `https://www.${landing}/console/experience?qwen3.8-flash`,
    anchorText: "qwen3.8-flash 体验",
  });
}
links.push({
  href: "https://www." + landing + "/price",
  anchorText: "定价",
});
links.push({
  href: "https://www." + landing + "/price/detail",
  anchorText: "产品定价",
});
links.push({
  href: billingHref,
  anchorText: "查看详情",
});

const picked = pickPriceFollowHref(links, {
  skuAnchor: "qwen3.8-flash",
  landingRegistrable: landing,
});
assert.ok(picked);
assert.ok(picked.href.includes("billing-for-model-studio"));
assert.equal(
  isDisqualifiedPlatformTotalPriceLink("https://www.aliyun.com/price", "aliyun.com"),
  true
);

const priceText =
  "qwen3.8-flash 输入 0.8 元/百万 tokens 输出 2.7 元/百万 tokens";
assert.equal(entityPriceMaterialReady(priceText, "qwen3.8-flash"), true);

const usdPrice =
  "qwen3.8-flash input $0.15 per million tokens output $0.47 per million tokens";
assert.equal(entityPriceMaterialReady(usdPrice, "qwen3.8-flash"), true);


const pad = "x".repeat(3000);
const deepPlain =
  pad +
  " intro text. " +
  "y".repeat(10000) +
  " qwen3.8-flash 输入 0.8 元/百万 tokens 输出 2.7 元/百万 tokens " +
  "z".repeat(5000);
const mergedCap = mergeSkuPriceExcerpt(deepPlain, "qwen3.8-flash", 3000, pad);
assert.ok(mergedCap.includes("qwen3.8-flash"), "rev8_merge_cap sku");
assert.equal(entityPriceMaterialReady(mergedCap, "qwen3.8-flash"), true);

let html = "<html><head>";
for (let i = 0; i < 4; i++) {
  html += "<script src=a" + i + "></script>";
}
html += "</head><body>";
html += "z".repeat(2700);
html += "<script>tail";
html += "y".repeat(105000);
html += "qwen3.8-flash 0.8 元 2.7 元 per million";
html += "</body></html>";
assert.equal(shouldSkipTrimForPriceMaterial(html, "qwen3.8-flash"), true);

console.log("test_official_platform_price.mjs OK");
