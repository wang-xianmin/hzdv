import assert from "node:assert/strict";
import {
  pickNextOpenCandidate,
  OPEN_FAILED_BLOCK_ZH,
} from "../../agent/functions/lib/web-intel-material-hints.js";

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

const rootReadThenDeep = `官网域：brand.example
【官网直查】
URL: https://brand.example/
正文
【官网搜索】
URL: https://brand.example/blog?id=old99
`;
assert.equal(
  pickNextOpenCandidate(rootReadThenDeep),
  "https://brand.example/blog?id=old99"
);

console.log("test_webintel_open_root_first.mjs OK");
