/**
 * 官网直读 SSRF：公网域名校验 + Cloudflare DoH（A/AAAA）
 */

const DOH_URL = "https://cloudflare-dns.com/dns-query";

export function normalizeHostname(host) {
  let h = String(host || "")
    .trim()
    .toLowerCase();
  if (!h) return "";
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
  const s = String(ip || "").trim().toLowerCase();
  if (!s) return false;
  if (s === "::1" || s === "::") return true;
  if (s.startsWith("fc") || s.startsWith("fd")) return true;
  if (s.startsWith("fe8") || s.startsWith("fe9") || s.startsWith("fea") || s.startsWith("feb"))
    return true;
  if (s.startsWith("::ffff:")) {
    const v4 = s.slice(7);
    return isPrivateIpv4(v4);
  }
  return false;
}

function answerLooksPrivate(ans) {
  const data = String((ans && ans.data) || "").trim();
  if (!data) return true;
  if (ans.type === 1 || ans.type === 28) {
    if (data.includes(":")) return isPrivateIpv6(data);
    return isPrivateIpv4(data);
  }
  return false;
}

export async function resolveHostViaDoh(host, opts) {
  const name = normalizeHostname(host);
  if (!name) return { ok: false, error: "bad_host" };
  const timeoutMs = (opts && opts.timeoutMs) || 2500;
  const fetchFn = (opts && opts.fetchImpl) || fetch;
  const types = [1, 28];
  for (const qtype of types) {
    const ctrl =
      typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      const res = await fetchFn(
        DOH_URL + "?name=" + encodeURIComponent(name) + "&type=" + qtype,
        {
          headers: { Accept: "application/dns-json" },
          signal: ctrl ? ctrl.signal : undefined,
        }
      );
      if (!res.ok) continue;
      const json = await res.json();
      const answers = Array.isArray(json.Answer) ? json.Answer : [];
      if (!answers.length) continue;
      for (const ans of answers) {
        if (answerLooksPrivate(ans)) {
          return { ok: false, error: "private_dns" };
        }
      }
      return { ok: true };
    } catch (e) {
      if (e && e.name === "AbortError") return { ok: false, error: "doh_timeout" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return { ok: false, error: "doh_nxdomain" };
}

export async function validatePublicHostname(host, opts) {
  const h = normalizeHostname(host);
  if (!h || h === "localhost") return { ok: false, error: "localhost" };
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return { ok: false, error: "ip_literal" };
  if (h.endsWith(".local") || h.endsWith(".internal")) return { ok: false, error: "local_suffix" };
  if (/metadata|169\.254|\.arpa$/i.test(h)) return { ok: false, error: "metadata" };
  return resolveHostViaDoh(h, opts);
}

export function normalizeOfficialDomain(raw) {
  let d = normalizeHostname(String(raw || "").replace(/^https?:\/\//i, "").split("/")[0]);
  if (!d || d.includes("/")) return "";
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(d))
    return "";
  return d.slice(0, 120);
}