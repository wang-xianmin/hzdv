import assert from "node:assert/strict";
import { appendOpenFailedUrlBlock } from "../../agent/functions/lib/intel-webctx-prefix.js";
import { parseOpenFailedUrls, MAX_OPEN_FAILED_URLS } from "../../agent/functions/lib/web-intel-material-hints.js";

let ctx = "官网域：example.test\n\n【官网搜索】\nURL: https://a.example.test/p";
ctx = appendOpenFailedUrlBlock(ctx, "https://a.example.test/p", "zh");
ctx = appendOpenFailedUrlBlock(ctx, "https://a.example.test/p", "zh");
const urls = parseOpenFailedUrls(ctx);
assert.equal(urls.length, 1);

let ctx2 = "官网域：example.test";
ctx2 = appendOpenFailedUrlBlock(ctx2, "https://a.example.test/p", "zh");
ctx2 = appendOpenFailedUrlBlock(ctx2, "https://b.example.test/q", "zh");
const urls2 = parseOpenFailedUrls(ctx2);
assert.equal(urls2.length, 2);
assert.ok(urls2.includes("https://a.example.test/p"));
assert.ok(urls2.includes("https://b.example.test/q"));
for (let i = 0; i < 12; i++) {
  ctx = appendOpenFailedUrlBlock(ctx, "https://u" + i + ".example.test/x", "zh");
}
assert.ok(parseOpenFailedUrls(ctx).length <= MAX_OPEN_FAILED_URLS);

console.log("test_webintel_open_fail_dedupe.mjs OK");