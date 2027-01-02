/**
 * 官网站内时效检索 query 与同域 URL 深浅打分（禁止写死站点/栏目）。
 */

import { isQuestionNeedsAuthoritativeAnswer } from "./web-intel-material-hints.js";

const RECENCY_EN = /latest|release|changelog|news|announcement|update/i;
const RECENCY_ZH = /最新|发布|更新|公告|新闻/;

export function buildOfficialDeprecationModelsQuery(message, entity) {
  const ent = String(entity || "").trim().slice(0, 60);
  const prefix = ent ? ent + " " : "";
  const msg = String(message || "");
  if (/[\u4e00-\u9fff]/.test(msg)) {
    return (prefix + "下架 deprecated models 型号列表").trim().slice(0, 200);
  }
  return (prefix + "deprecated models list deprecation").trim().slice(0, 200);
}

export function authoritativeDocsModelsPath(path, search) {
  const blob = ((path || "") + " " + (search || "")).toLowerCase();
  if (!/\/docs\//i.test(path || "")) return false;
  return /models|deprecated|下架/.test(blob);
}

export function buildOfficialRecencyQuery(message, entity) {
  const ent = String(entity || "").trim().slice(0, 60);
  const prefix = ent ? ent + " " : "";
  const msg = String(message || "");
  if (/[\u4e00-\u9fff]/.test(msg)) {
    return (prefix + "最新 发布 更新 公告").trim().slice(0, 200);
  }
  return (prefix + "latest release changelog news updates").trim().slice(0, 200);
}

export function buildOfficialSearchQueries(plan, message) {
  const raw = Array.isArray(plan && plan.queries) ? plan.queries : [];
  const msg = String(message || "");
  if (!isQuestionNeedsAuthoritativeAnswer(msg)) {
    const out = [];
    const q0 = String(raw[0] || (plan && plan.entity) || "").trim();
    if (q0) out.push(q0.slice(0, 200));
    const q1 = String(raw[1] || "").trim();
    if (q1) out.push(q1.slice(0, 200));
    return out.slice(0, 2);
  }
  const ent = String((plan && plan.entity) || "").trim().slice(0, 200) || "official";
  const q0 = String(raw[0] || ent).trim().slice(0, 200) || ent;
  const q1 = buildOfficialDeprecationModelsQuery(msg, plan && plan.entity);
  return [q0, q1];
}

const OFFICIAL_PRICING_QUERY_RE = /定价|价格|pricing|计费|token/i;

export function officialPricingSearchQuery(entity) {
  const ent = String(entity || "").trim().slice(0, 60);
  return ((ent ? ent + " " : "") + "定价 价格 pricing 计费 token")
    .trim()
    .slice(0, 200);
}

/** Replace (never append past the 2-query official search cap) one slot. */
export function replaceOfficialQueryWithPricing(queries, entity) {
  const list = (Array.isArray(queries) ? queries : [])
    .map((q) => String(q || "").trim())
    .filter(Boolean)
    .slice(0, 2);
  if (list.some((q) => OFFICIAL_PRICING_QUERY_RE.test(q))) return list;
  const pricingQuery = officialPricingSearchQuery(entity);
  if (list.length >= 2) list[list.length - 1] = pricingQuery;
  else if (list.length === 1) list[0] = pricingQuery;
  else list.push(pricingQuery);
  return list.slice(0, 2);
}

export function recencyQueryLooksGeneric(q) {
  const s = String(q || "");
  return RECENCY_ZH.test(s) || RECENCY_EN.test(s);
}

export function hasDeepIdQuery(search) {
  if (!search || search === "?") return false;
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  for (const [key, val] of params.entries()) {
    const k = key.toLowerCase();
    if (k === "page" || k === "p" || k === "offset") continue;
    if (k === "id" || k.endsWith("_id")) return true;
    if (val && /^\d{6,}$/.test(String(val))) return true;
  }
  return false;
}

export function lastSegmentLooksLikeId(seg) {
  const s = String(seg || "");
  if (/^[0-9a-f]{16,}$/i.test(s)) return true;
  if (/^\d{8,}$/.test(s)) return true;
  return false;
}

/** 分数越高越应先直读/先展示。 */
export function scoreOfficialDirectUrl(url, opts) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch (e) {
    return -1000;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return -1000;

  let score = 0;
  const path = u.pathname || "/";
  const segments = path.split("/").filter(Boolean);

  if (path === "/" || segments.length === 0) score += 100;

  const deepQuery = hasDeepIdQuery(u.search);
  if (!deepQuery && segments.length <= 2) score += 55;

  const auth = opts && opts.authoritativeQuestion;
  const docsPenalty = /\/docs(?:\/|$)/i.test(path) || /\/api(?:\/|$)/i.test(path);
  if (docsPenalty) {
    if (auth && authoritativeDocsModelsPath(path, u.search)) {
      score += 160;
    } else {
      score -= 85;
    }
  }

  if (deepQuery) score -= 70;

  if (segments.length >= 5) score -= 25;

  const last = segments[segments.length - 1] || "";
  if (lastSegmentLooksLikeId(last)) score -= 45;

  return score;
}

export function sortUrlsByRecencyScore(urls, opts) {
  const list = Array.isArray(urls) ? urls.slice() : [];
  list.sort((a, b) => scoreOfficialDirectUrl(b, opts) - scoreOfficialDirectUrl(a, opts));
  return list;
}

export function sortSearchResultsByRecencyScore(results) {
  const list = Array.isArray(results) ? results.slice() : [];
  list.sort(
    (a, b) =>
      scoreOfficialDirectUrl((b && b.url) || "", null) -
      scoreOfficialDirectUrl((a && a.url) || "", null)
  );
  return list;
}

/** 列表/根/分页 URL：禁止升格 substantive（深 id query 除外）。 */
export function isOfficialIndexUrl(url) {
  let u;
  try {
    u = new URL(String(url || ""));
  } catch (e) {
    return false;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  const path = u.pathname || "/";
  const segments = path.split("/").filter(Boolean);
  const params = new URLSearchParams(u.search.startsWith("?") ? u.search.slice(1) : u.search);
  for (const key of params.keys()) {
    const kl = String(key).toLowerCase();
    if (kl === "page" || kl === "p" || kl === "offset") return true;
  }
  if (hasDeepIdQuery(u.search)) return false;
  if (path !== "/" && segments.length === 1) return true;
  return false;
}
