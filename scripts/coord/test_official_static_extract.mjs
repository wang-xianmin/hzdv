import assert from "node:assert/strict";
import {
  classifyMaterialTier,
  buildOfficialPageText,
  measureVisibleMainArticlePlain,
  isFeedContentType,
} from "../../agent/functions/lib/official-web-static-extract.js";
import { isOfficialIndexUrl } from "../../agent/functions/lib/official-web-recency.js";
import { isJsShellText } from "../../agent/functions/lib/official-web-fetch.js";

const longArticle = "<article>" + "正文内容。. ".repeat(60) + "</article>";

// A: meta only → snippet
const htmlMeta =
  "<html><head><meta name=\"description\" content=\"" +
  "简介文字。. ".repeat(40) +
  "\"/></head><body><title>T</title></body></html>";
const builtA = buildOfficialPageText(
  { raw: htmlMeta, contentType: "text/html", url: "https://example.test/p" },
  isJsShellText
);
assert.equal(classifyMaterialTier({
  url: "https://example.test/posts/item",
  contentType: "text/html",
  html: htmlMeta,
  visibleMainArticlePlain: builtA.visibleMainArticlePlain,
  ldJsonArticleBodyLen: builtA.ldJsonArticleBodyLen,
  feedParsed: false,
}), "snippet");

// I: pagination list + long article → index
const urlPage = "https://example.test/news?page=2";
const htmlI = "<html><body>" + longArticle + "</body></html>";
assert.equal(isOfficialIndexUrl(urlPage), true);
assert.equal(
  classifyMaterialTier({
    url: urlPage,
    contentType: "text/html",
    html: htmlI,
    visibleMainArticlePlain: measureVisibleMainArticlePlain(htmlI),
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "index"
);

// J: two-segment article path → substantive
const urlJ = "https://example.test/blog/post-title";
const htmlJ = "<html><body>" + longArticle + "</body></html>";
assert.equal(isOfficialIndexUrl(urlJ), false);
assert.equal(
  classifyMaterialTier({
    url: urlJ,
    contentType: "text/html",
    html: htmlJ,
    visibleMainArticlePlain: measureVisibleMainArticlePlain(htmlJ),
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "substantive"
);

// N: ?id= deep query + long article → not index, substantive
const urlN = "https://example.test/article?id=99";
assert.equal(isOfficialIndexUrl(urlN), false);
assert.equal(
  classifyMaterialTier({
    url: urlN,
    contentType: "text/html",
    html: htmlJ,
    visibleMainArticlePlain: measureVisibleMainArticlePlain(htmlJ),
    ldJsonArticleBodyLen: 0,
    feedParsed: false,
  }),
  "substantive"
);

// two-segment list hub without page= is NOT index (rev3: 不扩两段列表)
assert.equal(isOfficialIndexUrl("https://example.test/blog/list-page"), false);

assert.equal(isOfficialIndexUrl("https://example.test/"), false);

// C: feed CT → index
assert.ok(isFeedContentType("application/atom+xml"));
const atom =
  '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><title>E1</title><summary>S1</summary></entry></feed>';
const builtC = buildOfficialPageText(
  { raw: atom, contentType: "application/atom+xml", url: "https://example.test/feed" },
  isJsShellText
);
assert.ok(builtC.feedParsed);
assert.equal(
  classifyMaterialTier({
    url: "https://example.test/feed",
    contentType: "application/atom+xml",
    feedParsed: true,
    visibleMainArticlePlain: 0,
    ldJsonArticleBodyLen: 0,
  }),
  "index"
);

console.log("test_official_static_extract.mjs OK");