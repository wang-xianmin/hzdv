import assert from "node:assert/strict";
import {
  buildOfficialSearchQueries,
  recencyQueryLooksGeneric,
} from "../../agent/functions/lib/official-web-recency.js";

const qs = buildOfficialSearchQueries(
  { entity: "Acme", queries: ["Acme API pricing", "Acme documentation"] },
  "Acme API 定价与文档"
);
assert.equal(qs.length, 2);
assert.equal(qs[0], "Acme API pricing");
assert.equal(qs[1], "Acme documentation");
assert.ok(!qs.every((q) => recencyQueryLooksGeneric(q)));

console.log("test_official_recency_no_false_positive.mjs OK");