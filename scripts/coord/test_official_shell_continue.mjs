import assert from "node:assert/strict";
import {
  OFFICIAL_MAX_DIRECT_ATTEMPTS,
  listOfficialFetchCandidates,
} from "../../agent/functions/lib/official-web-run.js";

assert.equal(OFFICIAL_MAX_DIRECT_ATTEMPTS, 4);
const cand = listOfficialFetchCandidates(
  [
    "https://docs.example.test/a",
    "https://example.test/b",
    "https://example.test/c",
    "https://example.test/d",
    "https://example.test/e",
  ],
  [],
  "example.test",
  OFFICIAL_MAX_DIRECT_ATTEMPTS
);
assert.equal(cand.length, 4);

console.log("test_official_shell_continue.mjs OK");