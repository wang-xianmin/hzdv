import assert from "node:assert/strict";
import {
  scoreOfficialDirectUrl,
  sortUrlsByRecencyScore,
} from "../../agent/functions/lib/official-web-recency.js";

const root = "https://doc.example/";
const models = "https://doc.example/docs/models/list";
const auth = { authoritativeQuestion: true };
const plain = scoreOfficialDirectUrl(models, null);
const authScore = scoreOfficialDirectUrl(models, auth);
assert.ok(authScore > plain, "auth docs/models must beat plain /docs penalty");
const sorted = sortUrlsByRecencyScore([models, root], auth);
assert.equal(sorted[0], models);

console.log("test_official_docs_models_candidate_order.mjs OK");
