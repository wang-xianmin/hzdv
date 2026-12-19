import {
  normalizeHostname,
  parseHttpUrl,
  validatePublicHostname,
} from "./official-web-guard.js";

const MAX_BYTES = 300 * 1024;
const ALLOWED_CT =
  /^(text\/html|application\/json|text\/plain|application\/xml|text\/xml|application\/xhtml\+xml)/i;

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
  });
  if (!doh.ok) return { ok: false, error: "doh_" + (doh.error || "fail") };

  let redirects = 0;
  while (true) {
    const rem = remainingMs(deadline);
    if (rem < 300) return { ok: false, error: "timeout" };
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), rem) : null;
    try {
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
        if (!current) return { ok: false, error: "redirect_host" };
        const d2 = await validatePublicHostname(current.host, {
          fetchImpl: fetchFn,
          deadlineMs: deadline,
          timeoutMs: Math.min(2500, remainingMs(deadline)),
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
      if (truncated && /html/i.test(ct)) {
        raw = trimIncompleteHtml(raw);
      }
      let text = "";
      if (/json/i.test(ct)) {
        if (truncated) {
          try {
            JSON.parse(raw);
          } catch (e) {
            return { ok: false, error: "json_truncated", url: current.url };
          }
        }
        text = summarizeJsonText(raw);
      } else text = stripHtmlToText(raw);
      if (isJsShellText(text)) return { ok: false, error: "js_shell", url: current.url };
      return {
        ok: true,
        url: current.url,
        fetchedAt: Date.now(),
        text: text.slice(0, 3000),
        contentType: ct,
        truncated,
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
