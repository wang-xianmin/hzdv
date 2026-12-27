import assert from "node:assert/strict";
import { formatOfficialSearchSection } from "../../agent/functions/lib/official-web-ctx.js";

const pack = {
  ok: true,
  results: [
    {
      title: "old capable",
      url: "https://example.test/blog?id=legacy",
      content: "currently the most capable model in the line",
    },
    {
      title: "news list",
      url: "https://example.test/news?page=1",
      content: "recent releases index",
    },
  ],
};
const text = formatOfficialSearchSection([pack], "en", "example.test", {
  sortByRecencyScore: true,
});
const iNews = text.indexOf("news?page=1");
const iOld = text.indexOf("blog?id=legacy");
assert.ok(iNews > 0 && iOld > 0);
assert.ok(iNews < iOld);

console.log("test_official_search_sort_authoritative.mjs OK");