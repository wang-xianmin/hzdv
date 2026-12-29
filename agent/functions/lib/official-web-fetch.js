import { bumpFromOpts } from "./official-subrequest.js";
import {
  hostAllowedForOfficialRedirect,
  normalizeHostname,
  parseHttpUrl,
  validatePublicHostname,
} from "./official-web-guard.js";
import {
  buildOfficialPageText,
  classifyMaterialTier,
} from "./official-web-static-extract.js";
import {
  extractOutboundHttpsLinks,
  mergeSkuPriceExcerpt,
  shouldSkipTrimForPriceMaterial,
} from "./official-platform-price.js";

const MAX_BYTES = 300 * 1024;
const ALLOWED_CT =
  /^(text\/html|application\/json|text\/plain|application\/xml|text\/xml|application\/xhtml\+xml|application\/rss\+xml|application\/atom\+xml)/i;

export function trimIncompleteHtml(html) {
  let s = String(html || "");
  for (const tag of ["script", "style"]) {
    const openRe = new RegExp("<" + tag + "\\b", "gi");
    const closeRe = new RegExp("</" + tag + "\\s*>", "gi");
    const openPositions = [];
    let m;
    openRe.lastIndex = 0;
    while ((m = openRe.exec(s)) !== null) openPositions.push(m.index);
    let closes = 0;
    closeRe.lastIndex = 0;
    while (closeRe.exec(s)) closes += 1;
    const opens = openPositions.length;
    if (opens > closes && openPositions.length > 0) {
      s = s.slice(0, openPositions[openPositions.length - 1]);
    }
  }
  return s;
}

function htmlFragmentToPlain(fragment) {
  let t = String(fragment || "");
  t = t.replace(/<[^>]+>/g, " ");
  return t
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function extractMainOrArticleHtml(htmlNoScript) {
  const s = String(htmlNoScript || "");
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


const EXCERPT_STOP = new Set([
  "ai",
  "api",
  "app",
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "you",
  "your",
  "free",
  "model",
  "models",
  "chat",
  "com",
  "org",
  "net",
]);

function excerptAsciiTokens(focus) {
  const parts = String(focus || "").toLowerCase().match(/[a-z0-9]+/g) || [];
  return parts.filter((t) => t.length >= 2 && !EXCERPT_STOP.has(t));
}

function excerptSearchTerms(focus) {
  const f = String(focus || "");
  const terms = new Set(excerptAsciiTokens(f));
  if (
    /免费额度|额度|限额|限流|速度|几轮|几次|quota|rate\s*limit|requests?\s*per|credit|limits?/i.test(
      f
    )
  ) {
    for (const t of [
      "rate limit",
      "requests per day",
      "requests per minute",
      "free model",
      "credits",
      "free models",
      "request",
      "faq",
    ])
      terms.add(t);
  }
  if (/免费模型|模型清单|哪些.*模型|free models|model list/i.test(f)) {
    for (const t of ["free models", "top models", "collection", "models ranked"])
      terms.add(t);
  }
  return [...terms];
}

function scoreExcerptSentence(sentence, terms) {
  const s = sentence.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const t = String(term).toLowerCase();
    if (!t) continue;
    if (s.includes(t)) score += t.includes(" ") ? 4 : 2;
  }
  return score;
}

export function selectRelevantExcerpt(text, focus, maxLen = 3000) {
  const full = String(text || "");
  const cap = Math.max(1, Number(maxLen) || 3000);
  if (full.length <= cap) return full;
  const focusStr = String(focus || "").trim();
  let titleLine = "";
  let body = full;
  const titleMatch = full.match(/^Title:\s*[^\n]+\n?/);
  if (titleMatch) {
    titleLine = titleMatch[0].replace(/\n$/, "");
    body = full.slice(titleMatch[0].length);
  }
  const terms = excerptSearchTerms(focusStr);
  if (!focusStr || !terms.length) return full.slice(0, cap);
  const sentences = body.split(/(?<=[.!?。！？])\s+/).filter((x) => x.trim());
  if (!sentences.length) return full.slice(0, cap);
  const scored = sentences.map((s, i) => ({
    s: s.trim(),
    score: scoreExcerptSentence(s, terms),
    i,
  }));
  if (!scored.some((x) => x.score > 0)) return full.slice(0, cap);
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  const parts = [];
  let used = titleLine ? titleLine.length + 1 : 0;
  const picked = new Set();
  for (const row of scored) {
    if (row.score <= 0) continue;
    const chunk = row.s;
    if (picked.has(row.i)) continue;
    const add = (parts.length ? 1 : 0) + chunk.length;
    if (used + add > cap) continue;
    parts.push(chunk);
    picked.add(row.i);
    used += add;
  }
  if (!parts.length) return full.slice(0, cap);
  let out = (titleLine ? titleLine + "\n" : "") + parts.join(" ");
  if (out.length > cap) out = (cap <= 1 ? out.slice(0, cap) : out.slice(0, cap - 1) + "…");
  return out.trim();
}


export function stripHtmlToText(html) {
  let s = String(html || "");
  s = s.replace(/<script[\s\S]*?<\/script>/gi, " ");
  s = s.replace(/<style[\s\S]*?<\/style>/gi, " ");
  const titleM = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? titleM[1].replace(/<[^>]+>/g, " ").trim() : "";
  const mainHtml = extractMainOrArticleHtml(s);
  let plain = "";
  if (mainHtml) {
    const mainPlain = htmlFragmentToPlain(mainHtml);
    if (mainPlain.length >= 100) plain = mainPlain;
  }
  if (!plain) plain = htmlFragmentToPlain(s);
  const body = plain.slice(0, 12000);
  const out = (title ? "Title: " + title + "\n" : "") + body;
  return out.trim();
}


export function summarizeJsonText(raw) {
  const t = String(raw || "").trim();
  if (!t) return "";
  try {
    const j = JSON.parse(t);
    return JSON.stringify(j, null, 0).slice(0, 12000);
  } catch (e) {
    return t.slice(0, 12000);
  }
}

export function isJsShellText(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length < 100) return true;
  if (/enable javascript|requires javascript|document\.cookie/i.test(s) && s.length < 800)
    return true;
  return false;
}

async function readBodyPrefix(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== "function") {
    const buf = await res.arrayBuffer();
    const truncated = buf.byteLength > maxBytes;
    const slice = truncated ? buf.slice(0, maxBytes) : buf;
    return { ok: true, bytes: new Uint8Array(slice), truncated };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const n = value ? value.byteLength : 0;
    if (n <= 0) continue;
    if (total + n > maxBytes) {
      const need = maxBytes - total;
      if (need > 0) chunks.push(value.slice(0, need));
      total = maxBytes;
      truncated = true;
      try {
        await reader.cancel();
      } catch (e) {}
      break;
    }
    chunks.push(value);
    total += n;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return { ok: true, bytes: out, truncated };
}

function deadlineMs(opts) {
  if (opts && opts.deadlineMs != null) return Number(opts.deadlineMs);
  return Date.now() + ((opts && opts.timeoutMs) || 7000);
}

function remainingMs(deadline) {
  return Math.max(0, deadline - Date.now());
}

/**
 * redirect manual；整段 DoH+fetch+redirect 共享 deadline。
 */
export async function fetchOfficialPage(startUrl, officialDomain, opts) {
  const domain = normalizeHostname(officialDomain);
  const maxRedirects = (opts && opts.maxRedirects) != null ? opts.maxRedirects : 2;
  const fetchFn = (opts && opts.fetchImpl) || fetch;
  const deadline = deadlineMs(opts);
  let current = parseHttpUrl(startUrl, domain);
  if (!current) return { ok: false, error: "bad_url" };

  if (remainingMs(deadline) < 300) return { ok: false, error: "timeout" };
  const doh = await validatePublicHostname(current.host, {
    fetchImpl: fetchFn,
    deadlineMs: deadline,
    timeoutMs: Math.min(2500, remainingMs(deadline)),
    subrequestCtx: opts && (typeof opts.subrequestCount === "number" ? opts : opts.subrequestCtx),
  });
  if (!doh.ok) return { ok: false, error: "doh_" + (doh.error || "fail") };

  let redirects = 0;
  while (true) {
    const rem = remainingMs(deadline);
    if (rem < 300) return { ok: false, error: "timeout" };
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), rem) : null;
    try {
      bumpFromOpts(opts, 1);
      const res = await fetchFn(current.url, {
        method: "GET",
        redirect: "manual",
        headers: {
          Accept:
            "text/html,application/json,text/plain,application/xhtml+xml;q=0.9,*/*;q=0.5",
          "User-Agent": "hzdv-official-fetch/1.0",
        },
        signal: ctrl ? ctrl.signal : undefined,
      });
      const status = res.status;
      if (status >= 300 && status < 400) {
        const loc = res.headers.get("Location") || res.headers.get("location");
        if (!loc || redirects >= maxRedirects) {
          return { ok: false, error: "redirect_limit" };
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, current.url).href;
        } catch (e) {
          return { ok: false, error: "bad_redirect" };
        }
        current = parseHttpUrl(nextUrl, domain);
        if (!current) {
          const loose = parseHttpUrl(nextUrl, "");
          if (
            !loose ||
            !hostAllowedForOfficialRedirect(loose.host, domain)
          ) {
            return { ok: false, error: "redirect_host" };
          }
          current = loose;
        }
        const d2 = await validatePublicHostname(current.host, {
          fetchImpl: fetchFn,
          deadlineMs: deadline,
          timeoutMs: Math.min(2500, remainingMs(deadline)),
          subrequestCtx: opts && (typeof opts.subrequestCount === "number" ? opts : opts.subrequestCtx),
        });
        if (!d2.ok) return { ok: false, error: "redirect_doh" };
        redirects += 1;
        continue;
      }
      if (!res.ok) return { ok: false, error: "http_" + status };
      const ct = String(res.headers.get("content-type") || "").split(";")[0].trim();
      if (!ALLOWED_CT.test(ct)) return { ok: false, error: "content_type" };
      const body = await readBodyPrefix(res, MAX_BYTES);
      if (!body.ok) return { ok: false, error: body.error || "read_fail" };
      let raw = new TextDecoder("utf-8", { fatal: false }).decode(body.bytes);
      const truncated = !!body.truncated;
      let htmlTrimMode = "none";
      if (truncated && /html/i.test(ct)) {
        const sku = opts && opts.skuAnchor;
        const priceMat = opts && opts.priceCompareMaterial;
        if (sku && priceMat && shouldSkipTrimForPriceMaterial(raw, sku)) {
          htmlTrimMode = "skip";
        } else {
          raw = trimIncompleteHtml(raw);
          htmlTrimMode = "legacy";
        }
      }
      if (/^application\/json/i.test(ct)) {
        if (truncated) {
          try {
            JSON.parse(raw);
          } catch (e) {
            return { ok: false, error: "json_truncated", url: current.url };
          }
        }
        const text = summarizeJsonText(raw);
        if (isJsShellText(text)) {
          return { ok: false, error: "js_shell", url: current.url };
        }
        const materialTier = classifyMaterialTier({
          url: current.url,
          contentType: ct,
          html: "",
          visibleMainArticlePlain: 0,
          ldJsonArticleBodyLen: 0,
          feedParsed: false,
        });
        return {
          ok: true,
          url: current.url,
          fetchedAt: Date.now(),
          text: selectRelevantExcerpt(text, opts && opts.focusText, 3000),
          contentType: ct,
          truncated,
          materialTier,
          extractSources: [],
          visibleLen: 0,
        };
      }
      const outboundLinks = extractOutboundHttpsLinks(raw);
      const buildOpts =
        opts && opts.skuAnchor
          ? {
              skuAnchor: opts.skuAnchor,
              priceCompareMaterial: !!opts.priceCompareMaterial,
              plainScanMax: 120000,
              maxPlainChars: opts.priceCompareMaterial ? 120000 : 12000,
            }
          : undefined;
      const built = buildOfficialPageText(
        { raw, contentType: ct, url: current.url, buildOpts },
        isJsShellText
      );
      let text = built.text;
      if (isJsShellText(text)) {
        return { ok: false, error: "js_shell", url: current.url, visibleLen: built.visibleMainArticlePlain };
      }
      const materialTier = classifyMaterialTier({
        url: current.url,
        contentType: ct,
        html: raw,
        mergedText: text,
        visibleMainArticlePlain: built.visibleMainArticlePlain,
        ldJsonArticleBodyLen: built.ldJsonArticleBodyLen,
        feedParsed: built.feedParsed,
      });
      let excerpt = selectRelevantExcerpt(text, opts && opts.focusText, 3000);
      const mergeFull = built.plainForSkuMerge || text;
      if (opts && opts.skuAnchor) {
        excerpt = mergeSkuPriceExcerpt(mergeFull, opts.skuAnchor, 3000, excerpt);
      }
      return {
        ok: true,
        url: current.url,
        fetchedAt: Date.now(),
        text: excerpt,
        contentType: ct,
        truncated,
        htmlTrimMode,
        materialTier,
        extractSources: built.extractSources,
        visibleLen: built.visibleMainArticlePlain,
        ldJsonArticleBodyLen: built.ldJsonArticleBodyLen,
        feedParsed: built.feedParsed,
        outboundLinks,
        plainForSkuMergeLen: built.plainForSkuMerge ? built.plainForSkuMerge.length : 0,
      };
    } catch (e) {
      if (e && e.name === "AbortError") return { ok: false, error: "timeout" };
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export function pickFirstOfficialUrl(planUrls, searchResults, officialDomain) {
  const domain = normalizeHostname(officialDomain);
  const list = Array.isArray(planUrls) ? planUrls : [];
  for (const u of list) {
    if (parseHttpUrl(u, domain)) return String(u).trim();
  }
  const results = Array.isArray(searchResults) ? searchResults : [];
  for (const r of results) {
    const u = r && r.url;
    if (parseHttpUrl(u, domain)) return String(u).trim();
  }
  return null;
}

export function extractPublicHttpsHost(url) {
  const parsed = parseHttpUrl(url, null);
  return parsed ? parsed.host : "";
}

export { MAX_BYTES };
