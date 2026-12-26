import assert from "node:assert/strict";
import {
  applyInsufficientPrefixIfNeeded,
  assembleIntelWebCtx,
} from "../../agent/functions/lib/intel-webctx-prefix.js";
import { WEB_CTX_HARD_CAP } from "../../agent/functions/lib/official-web-ctx.js";

const filler = "Z".repeat(12000);
const base = "【材料说明】x\n\n官网域：example.test\n\n【官网搜索】\n" + filler;
const merged = applyInsufficientPrefixIfNeeded(
  base,
  "zh",
  "当前旗舰是哪一款",
  true
);
assert.ok(merged.length <= WEB_CTX_HARD_CAP);
assert.match(merged.slice(0, 500), /官网域：example\.test/);
assert.match(merged.slice(0, 500), /【联网材料不足】/);

const padded = assembleIntelWebCtx(
  ["官网域：example.test", filler],
  WEB_CTX_HARD_CAP
);
assert.match(padded.slice(0, 500), /官网域：example\.test/);

console.log("test_webintel_insufficient_prefix_cap.mjs OK");