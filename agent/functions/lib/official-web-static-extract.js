/**
 * 同一次 GET 的静态摘录与 materialTier（不写死站点/型号）。
 */

import { isOfficialIndexUrl } from "./official-web-recency.js";

const FEED_CT = /^application\/(rss\+xml|atom\+xml)/i;
const SUPP_CAP = 24000;
const JSONLD_BODY_MIN = 100;
const VISIBLE_MAIN_MIN = 100;

function decodeHtmlEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'");
}

export function htmlFragmentToPlain(fragment) {
  let t = String(fragment || "");
  t = t.replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(t).replace(/\s+/g, " ").trim();
}

export function extractMainOrArticleHtml(html) {
  let s = String(html || "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  const mainClosed = s.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainClosed) return mainClosed[1];
  const articleClosed = s.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  if (articleClosed) return articleClosed[1];
  const mainOpen = s.match(/<main\b[^>]*>([\s\S]*)$/i);
  if (mainOpen) return mainOpen[1];
  const articleOpen = s.match(/<article\b[^>]*>([\s\S]*)$/i);
  if (articleOpen) return articleOpen[1];
  return null;
}

export function measureVisibleMainArticlePlain(html) {
  const frag = extractMainOrArticleHtml(html);
  if (!frag) return 0;
  return htmlFragmentToPlain(frag).length;
}

const LD_TYPES = /Article|NewsArticle|BlogPosting|WebPage/i;
const LD_STRING_KEYS = new Set([
  "headline",
  "name",
  "description",
  "articleBody",
  "datePublished",
]);

function collectJsonLdStrings(node, depth, budget, out) {
  if (!node || depth > 12 || budget.n <= 0) return;
  if (typeof node === "string") {
    if (node.length > 0) out.push(node);
    return;
  }
  if (Array.isArray(node)) {
    for (const x of node) collectJsonLdStrings(x, depth + 1, budget, out);
    return;
  }
  if (typeof node !== "object") return;
  const t = node["@type"];
  const typeOk =
    !t || (Array.isArray(t) ? t.some((x) => LD_TYPES.test(String(x))) : LD_TYPES.test(String(t)));
  for (const [k, v] of Object.entries(node)) {
    if (k === "@type") continue;
    if (typeof v === "string" && LD_STRING_KEYS.has(k)) {
      out.push(v);
      budget.n -= 1;
    } else if (k === "@graph" || k === "articleBody" || k === "mainEntity") {
      collectJsonLdStrings(v, depth + 1, budget, out);
    }
  }
}

export function measureLdJsonArticleBodyLen(html) {
  const s = String(html || "");
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let max = 0;
  while ((m = re.exec(s)) !== null) {
    try {
      const j = JSON.parse(m[1].trim());
      const walk = (o) => {
        if (!o || typeof o !== "object") return;
        if (typeof o.articleBody === "string") {
          max = Math.max(max, o.articleBody.length);
        }
        if (Array.isArray(o)) o.forEach(walk);
        else {
          for (const v of Object.values(o)) walk(v);
        }
      };
      walk(j);
    } catch (e) {}
  }
  return max;
}

function extractMetaDescriptions(html) {
  const s = String(html || "");
  const out = [];
  const metaRe =
    /<meta\b[^>]*(?:name\s*=\s*["'](?:description|twitter:description)["']|property\s*=\s*["']og:description["'])[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(s)) !== null) {
    const tag = m[0];
    const cm = tag.match(/content\s*=\s*["']([^"']*)["']/i);
    if (cm && cm[1]) out.push(decodeHtmlEntities(cm[1]).trim());
  }
  return out.filter(Boolean);
}

function extractNoscriptPlain(html) {
  const s = String(html || "");
  const re = /<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi;
  const parts = [];
  let m;
  while ((m = re.exec(s)) !== null) parts.push(htmlFragmentToPlain(m[1]));
  return parts.filter((x) => x.length > 0);
}

function extractEmbeddedJsonScriptPlain(html) {
  const s = String(html || "");
  const parts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const attrs = m[1] || "";
    const body = (m[2] || "").trim();
    if (!body || body.length > 120000) continue;
    const isJsonType = /type\s*=\s*["']application\/json["']/i.test(attrs);
    const isDataId = /\bid\s*=\s*["'][^"']*__(?:NEXT|NUXT|INITIAL|APP)_DATA__[^"']*["']/i.test(
      attrs
    );
    if (!isJsonType && !isDataId) continue;
    try {
      const j = JSON.parse(body);
      const strings = [];
      collectJsonLdStrings(j, 0, { n: 80 }, strings);
      if (strings.length) parts.push(strings.join(" ").slice(0, 8000));
    } catch (e) {
      parts.push(body.slice(0, 4000));
    }
  }
  return parts;
}

export function extractStaticSupplement(html) {
  const sources = [];
  const chunks = [];
  let total = 0;
  function add(kind, text) {
    const t = String(text || "").trim();
    if (!t) return;
    const piece = t.slice(0, Math.min(8000, SUPP_CAP - total));
    if (!piece) return;
    chunks.push(piece);
    sources.push(kind);
    total += piece.length;
  }
  for (const x of extractMetaDescriptions(html)) add("meta", x);
  const ldParts = [];
  const s = String(html || "");
  const re = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    try {
      collectJsonLdStrings(JSON.parse(m[1].trim()), 0, { n: 120 }, ldParts);
    } catch (e) {}
  }
  if (ldParts.length) add("jsonld", ldParts.join(" ").slice(0, 12000));
  for (const x of extractNoscriptPlain(html)) add("noscript", x);
  for (const x of extractEmbeddedJsonScriptPlain(html)) add("json-script", x);
  return { text: chunks.join("\n").slice(0, SUPP_CAP), sources };
}

function textContent(xml) {
  return String(xml || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseFeedToPlain(raw, contentType) {
  const s = String(raw || "").trim();
  if (!s) return { ok: false, error: "feed_empty" };
  const lower = s.slice(0, 500).toLowerCase();
  const isFeed =
    FEED_CT.test(contentType || "") ||
    lower.includes("<rss") ||
    lower.includes("<feed");
  if (!isFeed) return { ok: false, error: "not_feed" };
  const items = [];
  const itemRe = /<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi;
  let m;
  while ((m = itemRe.exec(s)) !== null && items.length < 8) {
    const block = m[1];
    const titleM = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleM ? textContent(titleM[1]) : "";
    let link = "";
    const linkM = block.match(/<link\b[^>]*href\s*=\s*["']([^"']+)["']/i);
    if (linkM) link = linkM[1];
    else {
      const lm = block.match(/<link[^>]*>([^<]*)<\/link>/i);
      if (lm) link = textContent(lm[1]);
    }
    const sumM =
      block.match(/<(?:description|summary|content)\b[^>]*>([\s\S]*?)<\/(?:description|summary|content)>/i) ||
      block.match(/<content:encoded[^>]*>([\s\S]*?)<\/content:encoded>/i);
    const summary = sumM ? textContent(sumM[1]).slice(0, 2000) : "";
    items.push({ title, link, summary });
  }
  if (!items.length) return { ok: false, error: "feed_parse" };
  const lines = items.map((it, i) => {
    const parts = [`#${i + 1}`];
    if (it.title) parts.push(it.title);
    if (it.link) parts.push(it.link);
    if (it.summary) parts.push(it.summary);
    return parts.join(" | ");
  });
  return { ok: true, text: lines.join("\n").slice(0, 12000), feedParsed: true };
}

export function isFeedContentType(ct) {
  const base = String(ct || "").split(";")[0].trim();
  return FEED_CT.test(base);
}

export function classifyMaterialTier(ctx) {
  const url = ctx && ctx.url;
  const contentType = ctx && ctx.contentType;
  const html = ctx && ctx.html;
  const feedParsed = !!(ctx && ctx.feedParsed);

  if (isFeedContentType(contentType) || feedParsed) return "index";
  if (isOfficialIndexUrl(url)) return "index";

  const visible = Number(ctx && ctx.visibleMainArticlePlain) || 0;
  const bodyLen = Number(ctx && ctx.ldJsonArticleBodyLen) || 0;
  if (visible >= VISIBLE_MAIN_MIN || bodyLen >= JSONLD_BODY_MIN) return "substantive";
  return "snippet";
}

export function plainBodyFromHtml(html) {
  let s = String(html || "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  const titleM = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? titleM[1].replace(/<[^>]+>/g, " ").trim() : "";
  const mainHtml = extractMainOrArticleHtml(s);
  let plain = "";
  if (mainHtml) {
    const mainPlain = htmlFragmentToPlain(mainHtml);
    if (mainPlain.length >= VISIBLE_MAIN_MIN) plain = mainPlain;
  }
  if (!plain) plain = htmlFragmentToPlain(s);
  return { title, plain };
}

export function buildVisibleTitleBodyHtml(html, opts) {
  const { title, plain } = plainBodyFromHtml(html);
  const maxPlain = opts && opts.maxPlainChars != null ? opts.maxPlainChars : 12000;
  const body = plain.slice(0, maxPlain);
  return (title ? "Title: " + title + "\n" : "") + body;
}

export function buildPlainForSkuMergeFromHtml(html, scanMax) {
  const { title, plain } = plainBodyFromHtml(html);
  const cap = Math.max(12000, Number(scanMax) || 120000);
  const body = plain.slice(0, cap);
  return (title ? "Title: " + title + "\n" : "") + body;
}

export function buildOfficialPageText({ raw, contentType, url, buildOpts }, isJsShellTextFn) {
  const ct = String(contentType || "").split(";")[0].trim();
  const feed = parseFeedToPlain(raw, ct);
  if (feed.ok) {
    return {
      ok: true,
      text: feed.text.trim(),
      extractSources: ["feed"],
      visibleMainArticlePlain: 0,
      ldJsonArticleBodyLen: 0,
      feedParsed: true,
    };
  }
  if (/json/i.test(ct)) {
    const text = String(raw || "").trim().slice(0, 12000);
    return {
      ok: true,
      text,
      extractSources: [],
      visibleMainArticlePlain: 0,
      ldJsonArticleBodyLen: 0,
      feedParsed: false,
    };
  }
  const visibleMainArticlePlain = measureVisibleMainArticlePlain(raw);
  const ldJsonArticleBodyLen = measureLdJsonArticleBodyLen(raw);
  const visOpts =
    buildOpts && buildOpts.priceCompareMaterial
      ? { maxPlainChars: buildOpts.maxPlainChars ?? 12000 }
      : undefined;
  let text = buildVisibleTitleBodyHtml(raw, visOpts);
  let plainForSkuMerge = null;
  if (buildOpts && buildOpts.skuAnchor) {
    plainForSkuMerge = buildPlainForSkuMergeFromHtml(
      raw,
      buildOpts.plainScanMax ?? 120000
    ).trim();
  }
  const sources = [];
  if (isJsShellTextFn(text)) {
    const sup = extractStaticSupplement(raw);
    if (sup.text) {
      text = (text ? text + "\n\n[static-excerpt]\n" : "[static-excerpt]\n") + sup.text;
      if (plainForSkuMerge) {
        plainForSkuMerge =
          (plainForSkuMerge ? plainForSkuMerge + "\n\n[static-excerpt]\n" : "[static-excerpt]\n") +
          sup.text;
      }
      sources.push(...sup.sources);
    }
  }
  return {
    ok: true,
    text: text.trim(),
    plainForSkuMerge: plainForSkuMerge || undefined,
    extractSources: sources,
    visibleMainArticlePlain,
    ldJsonArticleBodyLen,
    feedParsed: false,
  };
}

const DATE_PATTERNS = [
  /\b(20\d{2})-(\d{2})-(\d{2})\b/g,
  /\b(20\d{2})[/.](\d{1,2})[/.](\d{1,2})\b/g,
  /\b(20\d{2})年(\d{1,2})月(\d{1,2})日/g,
];

export function maxCalendarDateFromText(text) {
  const s = String(text || "");
  let maxTime = null;
  for (const re of DATE_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s)) !== null) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) continue;
      const t = Date.UTC(y, mo - 1, d);
      if (maxTime == null || t > maxTime) maxTime = t;
    }
  }
  return maxTime != null ? maxTime : null;
}

export function tierRank(tier) {
  if (tier === "substantive") return 2;
  if (tier === "snippet") return 1;
  return 0;
}

/** 仅标题+通用 meta，无正文/日期/feed 条目，不得作唯一直查依据。 */
export function isPublishQualityWeak(attempt) {
  if (!attempt || !attempt.ok) return false;
  if (attempt.materialTier !== "snippet") return false;
  const vis = Number(attempt.visibleLen ?? attempt.visibleMainArticlePlain) || 0;
  const body = Number(attempt.ldJsonArticleBodyLen) || 0;
  if (vis >= 100 || body >= 100) return false;
  if (maxCalendarDateFromText(attempt.text) != null) return false;
  if (attempt.feedParsed && /#\d+\s*\|/.test(String(attempt.text || ""))) return false;
  const src = attempt.extractSources || [];
  if (!src.length) return true;
  if (src.some((s) => s === "feed")) return false;
  return src.every((s) => s === "meta");
}