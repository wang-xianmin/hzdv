import assert from "node:assert/strict";
import { scoreOfficialDirectUrl } from "../../agent/functions/lib/official-web-recency.js";

const root = scoreOfficialDirectUrl("https://example.test/");
const blog = scoreOfficialDirectUrl("https://example.test/blog");
const blogId = scoreOfficialDirectUrl("https://example.test/blog?id=99");
const newsPage = scoreOfficialDirectUrl("https://example.test/news?page=2");
const docs = scoreOfficialDirectUrl("https://example.test/docs/old");

assert.ok(blog > blogId);
assert.ok(newsPage > blogId);
assert.ok(root >= blog);
assert.ok(docs < blog);

console.log("test_official_url_score_shallow_deep.mjs OK");