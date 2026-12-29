/**
 * Platform vs vendor/document official price material (compare questions).
 */
import {
  extractSeriesAnchors,
  extractVersionedModelSkus,
} from "./web-intel-material-hints.js";
import { registrableDomain, normalizeHostname } from "./official-web-guard.js";

const PRICE_COMPARE_MSG_RE =
  /定价|价格|计费|多少钱|相比|对比|哪个更贵|比价/i;

const PRICING_ANCHOR_RE = /定价|价格|价目|计费|pricing|价表|收费标准/i;
const EXPERIENCE_RE =
  /console|experience|login|playground|trial|控制台|体验|开通/i;

const VENDOR_SKU_RULES = [
  { entity: "Qwen", re: /qwen|通义|千问|dashscope/i },
  { entity: "GLM", re: /glm|智谱|zhipu/i },
  { entity: "MiniMax", re: /minimax/i },
  { entity: "Ling", re: /ling|百灵|inclusion/i },
  { entity: "OpenRouter", re: /openrouter/i },
];

export function isVendorOfficialPriceCompareQuestion(message, vendors) {
  const list = Array.isArray(vendors) ? vendors : [];
  if (list.length < 2) return false;
  return PRICE_COMPARE_MSG_RE.test(String(message || ""));
}

export function vendorTokenMatchesEntity(sku, entity) {
  const ent = String(entity || "").trim();
  const s = String(sku || "").toLowerCase();
  if (!ent || !s) return false;
  for (const row of VENDOR_SKU_RULES) {
    if (row.entity === ent) return row.re.test(s);
  }
  return s.includes(ent.toLowerCase());
}

export function mapSkuAnchorByPlanEntity(message, plans) {
  const msg = String(message || "");
  const list = Array.isArray(plans) ? plans : [];
  const out = {};
  for (const p of list) {
    const ent = p && p.entity;
    if (!ent) continue;
    const anchors = extractSeriesAnchors(msg, ent);
    const ver = extractVersionedModelSkus(msg, anchors);
    const matched = ver
      .map((x) => (typeof x === "string" ? x : x && x.sku))
      .filter(Boolean)
      .filter((sku) => vendorTokenMatchesEntity(sku, ent));
    let skuAnchor = null;
    if (matched.length === 1) {
      skuAnchor = matched[0];
    } else if (matched.length > 1) {
      skuAnchor = matched.sort((a, b) => {
        const ga = parseFloat((String(a).match(/(\d+(?:\.\d+)?)/) || [])[1] || "0");
        const gb = parseFloat((String(b).match(/(\d+(?:\.\d+)?)/) || [])[1] || "0");
        return gb - ga;
      })[0];
    }
    out[ent] = skuAnchor;
  }
  return out;
}

function windowHasPriceSignal(win) {
  const cny =
    /(?:¥|￥|\d+(?:\.\d+)?\s*元|元\s*\/|\/\s*(?:百万|万)?\s*tokens?)/i.test(win);
  const usd =
    /(?:\$|USD|US\$)/i.test(win) &&
    /(?:per\s*(?:million|m)\s*tokens?|\/\s*(?:million|m)\s*tokens?|百万\s*tokens?)/i.test(
      win
    );
  const usdTable =
    /(?:\$|USD|US\$)/i.test(win) &&
    /(?:input|output|输入|输出)/i.test(win);
  return cny || usd || usdTable;
}

export function entityPriceMaterialReady(text, skuAnchor) {
  const blob = String(text || "");
  const needle = String(skuAnchor || "").trim();
  if (!needle) return false;
  const idx = blob.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return false;
  const win = blob.slice(Math.max(0, idx - 1200), Math.min(blob.length, idx + needle.length + 1200));
  if (!windowHasPriceSignal(win)) return false;
  const nums = win.match(/\d+(?:\.\d+)?/g) || [];
  return nums.some((n) => /\./.test(n) || parseFloat(n) > 0);
}

export function isPlatformCatalogOrMarketingLanding(probe, skuAnchor) {
  if (!probe || !probe.ok) return false;
  let path = "";
  try {
    path = new URL(probe.url || "").pathname || "";
  } catch (e) {
    path = "";
  }
  if (/\/product\//i.test(path)) return true;
  const tier = probe.materialTier;
  if (
    (tier === "index" || tier === "snippet") &&
    !entityPriceMaterialReady(probe.text, skuAnchor)
  ) {
    return true;
  }
  if (!entityPriceMaterialReady(probe.text, skuAnchor) && /\/product\//i.test(path)) {
    return true;
  }
  return false;
}

export function extractOutboundHttpsLinks(html) {
  const s = String(html || "");
  const out = [];
  const seen = new Set();
  const re =
    /<a\s[^>]*href\s*=\s*["'](https:\/\/[^"'#\s]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(s))) {
    const href = m[1].trim();
    const anchorText = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ href, anchorText });
  }
  return out;
}

export function linkHasOfficialPricePath(href) {
  const raw = String(href || "").toLowerCase();
  let pathname = raw;
  try {
    pathname = (new URL(href).pathname || "").toLowerCase();
  } catch (e) {
    /* keep raw */
  }
  const hay = pathname + " " + raw;
  if (/\/model-pricing(\/|$|\?|#)/i.test(hay)) return true;
  if (/\/models\/price(\/|$|\?|#)/i.test(hay)) return true;
  if (/\/pricing(\/|$|\?|#)/i.test(hay)) return true;
  if (/\/billing(-|\/|\?|#|$)/i.test(hay)) return true;
  if (hay.includes("billing-for-")) return true;
  return false;
}

export function isDisqualifiedPlatformTotalPriceLink(href, landingRegistrable) {
  const land = String(landingRegistrable || "").toLowerCase();
  if (!land) return false;
  let host = "";
  let pathname = "";
  try {
    const u = new URL(href);
    host = normalizeHostname(u.hostname);
    pathname = u.pathname || "";
  } catch (e) {
    return false;
  }
  if (registrableDomain(host) !== land) return false;
  const p = pathname.replace(/\/+$/, "") || "/";
  if (p === "/price") return true;
  if (p === "/price/detail") return true;
  if (p.startsWith("/price/detail/")) return true;
  return false;
}

export function isRejectedPlatformMarketingFinalUrl(finalUrl, landingRegistrable) {
  return isDisqualifiedPlatformTotalPriceLink(finalUrl, landingRegistrable);
}

function linkFlags(link, skuAnchor, landingRegistrable) {
  const href = link.href;
  const anchorText = link.anchorText || "";
  const blob = (href + " " + anchorText).toLowerCase();
  const sku = String(skuAnchor || "").toLowerCase();
  const disqualified = isDisqualifiedPlatformTotalPriceLink(href, landingRegistrable);
  const hasPricePath = linkHasOfficialPricePath(href);
  const hasPricingAnchor = PRICING_ANCHOR_RE.test(anchorText);
  const hasSkuCooccur = sku && blob.includes(sku);
  const isExperience = EXPERIENCE_RE.test(blob);
  return { disqualified, hasPricePath, hasPricingAnchor, hasSkuCooccur, isExperience };
}

export function pickPriceFollowHref(outboundLinks, opts) {
  const links = Array.isArray(outboundLinks) ? outboundLinks : [];
  const skuAnchor = opts && opts.skuAnchor;
  const landingRegistrable = opts && opts.landingRegistrable;
  const scored = [];
  for (let i = 0; i < links.length; i++) {
    const f = linkFlags(links[i], skuAnchor, landingRegistrable);
    if (f.disqualified) continue;
    if (f.isExperience && !f.hasPricePath && !f.hasPricingAnchor) continue;
    if (!f.hasPricePath && !f.hasPricingAnchor) continue;
    scored.push({ i, link: links[i], f });
  }
  if (!scored.length) return null;
  scored.sort((a, b) => {
    if (a.f.isExperience !== b.f.isExperience) return a.f.isExperience ? 1 : -1;
    if (a.f.hasPricePath !== b.f.hasPricePath) return a.f.hasPricePath ? -1 : 1;
    if (a.f.hasPricingAnchor !== b.f.hasPricingAnchor) return a.f.hasPricingAnchor ? -1 : 1;
    if (a.f.hasSkuCooccur !== b.f.hasSkuCooccur) return a.f.hasSkuCooccur ? -1 : 1;
    return a.i - b.i;
  });
  return scored[0].link;
}

export function mergeSkuPriceExcerpt(fullText, skuAnchor, maxLen, existingExcerpt) {
  const cap = Math.max(1, Number(maxLen) || 3000);
  const ex = String(existingExcerpt || "");
  if (entityPriceMaterialReady(ex, skuAnchor)) return ex;
  const full = String(fullText || "");
  const needle = String(skuAnchor || "");
  const idx = full.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return ex.slice(0, cap);
  const slice = full.slice(Math.max(0, idx - 600), Math.min(full.length, idx + needle.length + 900));
  let merged = ex ? ex + "\n…\n" + slice : slice;
  if (merged.length > cap) merged = merged.slice(0, cap - 1) + "…";
  return merged.trim();
}
