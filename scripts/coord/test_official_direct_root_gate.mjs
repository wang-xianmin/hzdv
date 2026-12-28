import assert from "node:assert/strict";
import { pickPrimaryDirectAttemptWithOpts } from "../../agent/functions/lib/official-web-run.js";
import { isPublishQualityWeak } from "../../agent/functions/lib/official-web-static-extract.js";

const opts = {
  authoritativeQuestion: true,
  message: "SeriesX flagship?",
  entity: "SeriesX",
  officialDomain: "seriesx.example",
};
const rootAttempt = {
  ok: true,
  url: "https://seriesx.example/",
  text: "SeriesX4-Max hero",
  materialTier: "snippet",
};
const deepAttempt = {
  ok: true,
  url: "https://seriesx.example/blog?id=9",
  text: "2026-01-01 SeriesX3-Max " + "article ".repeat(60),
  materialTier: "substantive",
};
assert.ok(isPublishQualityWeak(rootAttempt));
assert.ok(!isPublishQualityWeak(deepAttempt));

const primary = pickPrimaryDirectAttemptWithOpts([deepAttempt, rootAttempt], opts);
assert.equal(primary.url, rootAttempt.url);

console.log("test_official_direct_root_gate.mjs OK");
