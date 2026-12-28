import assert from "node:assert/strict";
import {
  buildOfficialSearchQueries,
  buildOfficialRecencyQuery,
  recencyQueryLooksGeneric,
} from "../../agent/functions/lib/official-web-recency.js";

const qs = buildOfficialSearchQueries(
  { entity: "Ling", queries: [] },
  "Ling 现在的旗舰模型是哪个？"
);
assert.equal(qs.length, 2);
assert.match(qs[1], /deprecated|下架|models/i);
assert.notEqual(qs[0], buildOfficialRecencyQuery("Ling 现在的旗舰模型是哪个？", "Ling"));
assert.ok(!recencyQueryLooksGeneric(qs[1]) || /deprecated|models|下架/.test(qs[1]));

console.log("test_official_search_queries_deprecation.mjs OK");
