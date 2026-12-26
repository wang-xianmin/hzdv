import assert from "node:assert/strict";
import { appendOpenFailedUrlBlock } from "../../agent/functions/lib/intel-webctx-prefix.js";
import { parseOpenFailedUrls, MAX_OPEN_FAILED_URLS } from "../../agent/functions/lib/web-intel-material-hints.js";

let ctx = "官网域：example.test\n\n【官网搜索】\nURL: https://a.example.test/p";
ctx = appendOpenFailedUrlBlock(ctx, "https://a.example.test/p", "zh");
ctx = appendOpenFailedUrlBlock(ctx, "https://a.example.test/p", "zh");
const urls = parseOpenFailedUrls(ctx);
assert.equal(urls.length, 1);
for (let i = 0; i < 12; i++) {
  ctx = appendOpenFailedUrlBlock(ctx, "https://u" + i + ".example.test/x", "zh");
}
assert.ok(parseOpenFailedUrls(ctx).length <= MAX_OPEN_FAILED_URLS);

console.log("test_webintel_open_fail_dedupe.mjs OK");