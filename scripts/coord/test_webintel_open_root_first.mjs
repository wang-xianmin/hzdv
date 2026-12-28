import assert from "node:assert/strict";
import {
  pickNextOpenCandidate,
  OPEN_FAILED_BLOCK_ZH,
  extractOfficialDirectReadUrls,
  officialRootAlreadyInDirectRead,
} from "../../agent/functions/lib/web-intel-material-hints.js";
import { formatOfficialDirectSection } from "../../agent/functions/lib/official-web-ctx.js";

const deepOnly = `官网域：brand.example
【官网搜索】
URL: https://brand.example/blog?id=old99
`;
assert.equal(pickNextOpenCandidate(deepOnly), "https://brand.example/");

const failedRoot = `官网域：brand.example
${OPEN_FAILED_BLOCK_ZH}
https://brand.example/
【官网搜索】
URL: https://brand.example/news/post
`;
assert.equal(
  pickNextOpenCandidate(failedRoot),
  "https://brand.example/news/post"
);

const rootSection = formatOfficialDirectSection(
  {
    ok: true,
    url: "https://brand.example/",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    text: "homepage body",
    materialTier: "snippet",
  },
  "zh"
);
const rootReadThenDeep = `官网域：brand.example

${rootSection}

【官网搜索】
URL: https://brand.example/blog?id=old99
`;
assert.ok(
  officialRootAlreadyInDirectRead(rootReadThenDeep, "brand.example"),
  "prod inline header must mark root as read"
);
assert.deepEqual(extractOfficialDirectReadUrls(rootReadThenDeep), [
  "https://brand.example/",
]);
assert.equal(
  pickNextOpenCandidate(rootReadThenDeep),
  "https://brand.example/blog?id=old99"
);

const rootSectionEn = formatOfficialDirectSection(
  {
    ok: true,
    url: "https://brand.example/",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    text: "homepage",
    materialTier: "snippet",
  },
  "en"
);
const enCtx = `Official domain: brand.example

${rootSectionEn}

[Official site search]
URL: https://brand.example/blog?id=en1
`;
assert.ok(officialRootAlreadyInDirectRead(enCtx, "brand.example"));
assert.equal(
  pickNextOpenCandidate(enCtx.replace("Official domain:", "官网域：")),
  "https://brand.example/blog?id=en1"
);

console.log("test_webintel_open_root_first.mjs OK");