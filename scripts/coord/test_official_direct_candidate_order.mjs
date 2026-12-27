import assert from "node:assert/strict";
import { listOfficialFetchCandidates } from "../../agent/functions/lib/official-web-run.js";

const results = [
  { url: "https://example.test/docs/old-guide" },
  { url: "https://example.test/blog?id=legacy99" },
  { url: "https://example.test/blog" },
];
const plan = ["https://example.test/docs/old-guide"];
const cand = listOfficialFetchCandidates(plan, results, "example.test", 4, {
  authoritativeQuestion: true,
});
assert.ok(cand.length >= 2);
assert.equal(cand[0], "https://example.test/");
assert.ok(
  cand.indexOf("https://example.test/blog") < cand.indexOf("https://example.test/blog?id=legacy99") ||
    cand.indexOf("https://example.test/blog") < cand.indexOf("https://example.test/docs/old-guide")
);

console.log("test_official_direct_candidate_order.mjs OK");