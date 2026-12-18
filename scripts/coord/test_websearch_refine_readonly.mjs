import assert from "node:assert/strict";
import { loadWebsearchRefineRules } from "../../agent/functions/lib/websearch-refine-store.js";

let puts = 0;
let dels = 0;
const kv = {
  async get() {
    return null;
  },
  async getWithMetadata() {
    return { value: null };
  },
  async put() {
    puts += 1;
  },
  async delete() {
    dels += 1;
  },
};

const loaded = await loadWebsearchRefineRules(kv, { readOnly: true });
assert.ok(Array.isArray(loaded.rules) && loaded.rules.length > 0);
assert.equal(puts, 0);
assert.equal(dels, 0);

console.log("test_websearch_refine_readonly.mjs OK");