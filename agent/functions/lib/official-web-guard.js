import { hasDeepIdQuery } from "./official-web-recency.js";
import { bumpFromOpts, resolveSubrequestCtx } from "./official-subrequest.js";

/**
 * 官网直读 SSRF：公网域名校验 + Cloudflare DoH（A/AAAA）
 */

const DOH_URL = "https://cloudflare-dns.com/dns-query";

// Per-request DoH cache: hung on the request-scoped ctx resolved from
// opts.subrequestCtx (the shared runCtx), so it is created and destroyed
// with that single request. No module-level state, no cross-request reuse.
// A hit re-runs the private-IP check over the cached answers and mirrors
// the A+AAAA subrequest counting, so budget semantics are unchanged;
// only the real network queries are saved.
function dohCacheForOpts(opts) {
  if (!opts || typeof opts !== "object") return null;
  const candidate =
    opts.subrequestCtx && typeof opts.subrequestCtx === "object"
      ? opts.subrequestCtx
      : typeof opts.subrequestCount === "number"
        ? opts
        : null;
  if (!candidate) return null;
  const root = resolveSubrequestCtx(candidate);
  if (!root) return null;
  if (!(root.__dohOkByHost instanceof Map)) {
    root.__dohOkByHost = new Map();
  }
  return root.__dohOkByHost;
}

export function normalizeHostname(host) {
  let h = String(host || "")
    .trim()
    .toLowerCase();
  if (!h) return "";
  if (h.includes("%")) h = h.split("%")[0];
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    if (end > 0) h = h.slice(1, end);
  }
  const colon = h.indexOf(":");
  if (colon > 0 && h.indexOf(".") < 0) h = h.slice(0, colon);
  else if (colon > 0) h = h.slice(0, colon);
  h = h.replace(/\.$/, "");
  return h.slice(0, 253);
}

export function hostMatchesOfficialDomain(host, officialDomain) {
  const h = normalizeHostname(host);
  const d = normalizeHostname(officialDomain);
  if (!h || !d) return false;
  if (h === d) return true;
  return h.endsWith("." + d);
}


export function registrableDomain(host) {
  const h = normalizeHostname(host);
  if (!h) return "";
  const parts = h.split(".").filter(Boolean);
  if (parts.length < 2) return h;
  return parts.slice(-2).join(".");
}

export function hostAllowedForOfficialRedirect(host, lockedDomain) {
  const h = normalizeHostname(host);
  const d = normalizeHostname(lockedDomain);
  if (!h || !d) return false;
  if (hostMatchesOfficialDomain(h, d)) return true;
  return registrableDomain(h) === registrableDomain(d);
}

export function parseHttpUrl(url, officialDomain) {
  const s = String(url || "").trim();
  if (!s || s.length > 2048) return null;
  if (/[\x00-\x1f\x7f]/.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  const port = u.port ? Number(u.port) : 443;
  if (!port || port < 1 || port > 65535 || port !== 443) return null;
  const host = normalizeHostname(u.hostname);
  if (!host || host === "localhost") return null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) return null;
  if (officialDomain) {
    if (!hostMatchesOfficialDomain(host, officialDomain)) return null;
  }
  return { url: u.href, host };
}

export function isOfficialSiteRootUrl(url, officialDomain) {
  const s = String(url || "").trim();
  if (!s) return false;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = normalizeHostname(u.hostname);
  const d = normalizeHostname(officialDomain);
  if (!host || !d || !hostMatchesOfficialDomain(host, d)) return false;
  const path = u.pathname || "/";
  if (path !== "/" && path !== "") return false;
  return !hasDeepIdQuery(u.search || "");
}

export function isPrivateIpv4(ip) {
  const p = String(ip || "").trim();
  const m = p.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const a = m.slice(1).map(Number);
  if (a[0] === 10) return true;
  if (a[0] === 127) return true;
  if (a[0] === 0) return true;
  if (a[0] === 169 && a[1] === 254) return true;
  if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return true;
  if (a[0] === 192 && a[1] === 168) return true;
  if (a[0] === 100 && a[1] >= 64 && a[1] <= 127) return true;
  return false;
}

export function isPrivateIpv6(ip) {
  let s = String(ip || "").trim().toLowerCase();
  if (!s) return false;
  if (s.includes("%")) s = s.split("%")[0];
  if (s === "::1" || s === "::") return true;
  if (s.startsWith("fc") || s.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(s)) return true;
  if (s.startsWith("::ffff:")) return true;
  return false;
}

function ipAnswersFromDoh(json) {
  const answers = Array.isArray(json && json.Answer) ? json.Answer : [];
  return answers.filter((ans) => ans && (ans.type === 1 || ans.type === 28));
}

function answerLooksPrivate(ans) {
  const data = String((ans && ans.data) || "").trim();
  if (!data) return true;
  if (data.includes(":")) return isPrivateIpv6(data);
  return isPrivateIpv4(data);
}

async function dohQueryType(name, qtype, fetchFn, signal, opts) {
  bumpFromOpts(opts, 1);
  const res = await fetchFn(
    DOH_URL + "?name=" + encodeURIComponent(name) + "&type=" + qtype,
    {
      headers: { Accept: "application/dns-json" },
      signal,
    }
  );
  if (!res.ok) return { ok: false, error: "doh_http_" + res.status };
  const json = await res.json();
  if (json == null || typeof json !== "object") return { ok: false, error: "doh_bad_status" };
  if (!Object.prototype.hasOwnProperty.call(json, "Status")) {
    return { ok: false, error: "doh_bad_status" };
  }
  const st = json.Status;
  if (typeof st !== "number" || !Number.isFinite(st)) {
    return { ok: false, error: "doh_bad_status" };
  }
  if (st !== 0) return { ok: false, error: "doh_status_" + st };
  const answers = ipAnswersFromDoh(json);
  if (!answers.length) return { ok: true, hasRecords: false, answers };
  for (const ans of answers) {
    if (answerLooksPrivate(ans)) return { ok: false, error: "private_dns" };
  }
  return { ok: true, hasRecords: true, answers };
}

export async function resolveHostViaDoh(host, opts) {
  const name = normalizeHostname(host);
  if (!name) return { ok: false, error: "bad_host" };
  const timeoutMs = (opts && opts.timeoutMs) || 2500;
  const fetchFn = (opts && opts.fetchImpl) || fetch;
  const deadline =
    opts && opts.deadlineMs != null ? Number(opts.deadlineMs) : Date.now() + timeoutMs;

  function remaining() {
    return Math.max(0, deadline - Date.now());
  }

  const okCache = dohCacheForOpts(opts);
  if (okCache && okCache.has(name)) {
    if (remaining() < 200) return { ok: false, error: "doh_timeout" };
    const hit = okCache.get(name) || {};
    const hitAnswers = Array.isArray(hit.answers) ? hit.answers : [];
    for (const ans of hitAnswers) {
      if (answerLooksPrivate(ans)) return { ok: false, error: "private_dns" };
    }
    bumpFromOpts(opts, 2);
    return { ok: true, cached: true };
  }

  let sawPublic = false;
  const collectedAnswers = [];
  const types = [1, 28];
  for (const qtype of types) {
    const rem = remaining();
    if (rem < 200) return { ok: false, error: "doh_timeout" };
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), rem) : null;
    try {
      const r = await dohQueryType(name, qtype, fetchFn, ctrl ? ctrl.signal : undefined, opts);
      if (!r.ok) return r;
      if (r.hasRecords) sawPublic = true;
      if (Array.isArray(r.answers)) collectedAnswers.push(...r.answers);
    } catch (e) {
      if (e && e.name === "AbortError") return { ok: false, error: "doh_timeout" };
      return { ok: false, error: "doh_fail" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (!sawPublic) return { ok: false, error: "doh_empty" };
  if (okCache) okCache.set(name, { answers: collectedAnswers });
  return { ok: true };
}

export async function validatePublicHostname(host, opts) {
  const h = normalizeHostname(host);
  if (!h || h === "localhost") return { ok: false, error: "localhost" };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return { ok: false, error: "ip_literal" };
  if (h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".arpa"))
    return { ok: false, error: "local_suffix" };
  if (/metadata|169\.254/i.test(h)) return { ok: false, error: "metadata" };
  const parts = h.split(".");
  if (parts.length < 2) return { ok: false, error: "single_label" };
  return resolveHostViaDoh(h, opts);
}

export function normalizeOfficialDomain(raw) {
  let d = normalizeHostname(
    String(raw || "")
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
  );
  if (!d || d.includes("/")) return "";
  if (d === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(d)) return "";
  if (d.endsWith(".local") || d.endsWith(".internal") || d.endsWith(".arpa")) return "";
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d))
    return "";
  return d.slice(0, 120);
}