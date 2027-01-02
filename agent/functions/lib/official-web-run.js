import { searchTavily, formatWebContext } from "./tavily.js";
import {
  normalizeOfficialDomain,
  validatePublicHostname,
} from "./official-web-guard.js";
import {
  brandSeedRootRejectsDomainLock,
} from "./official-web-brand-seed.js";
import {
  extractPublicHttpsHost,
  fetchOfficialPage,
  pickFirstOfficialUrl,
} from "./official-web-fetch.js";
import {
  assembleWebCtxHardCap,
  formatOfficialDirectSection,
  formatOfficialSearchSection,
  formatOfficialDomainLine,
  formatOfficialNoDirectDisclaimer,
  filterOfficialSearchPacks,
  WEB_CTX_HARD_CAP,
  balanceOfficialWebCtxSections,
  trimSectionToCap,
  OFFICIAL_DIRECT_MAX_WITH_SEARCH,
  joinWebCtxSections,
  parseEntityTaggedDirectParts,
  assemblePriceCompareWebCtxFromParts,
} from "./official-web-ctx.js";
import { parseHttpUrl, isOfficialSiteRootUrl, registrableDomain } from "./official-web-guard.js";
import {
  domainAsciiTokenMatch,
  domainMatchesEntityBrand,
  officialDiscoverQueriesForEntity,
  officialBrandSeedDomains,
  seedDomainMatchesEntity,
  isBlockedDiscoverPair,
  isJunkOfficialEntity,
  collectBrandDiscoverPhrases,
} from "./official-web-discover.js";
import {
  buildOfficialSearchQueries,
  replaceOfficialQueryWithPricing,
  sortUrlsByRecencyScore,
  scoreOfficialDirectUrl,
  hasDeepIdQuery,
  lastSegmentLooksLikeId,
} from "./official-web-recency.js";
import {
  isQuestionNeedsAuthoritativeAnswer,
  officialDirectLandingEntityRelevant,
  extractSeriesAnchors,
  bestMainGenerationFromAttempt,
} from "./web-intel-material-hints.js";
import {
  bumpSubrequests,
  bumpFromOpts,
  entityOfficialSubrequestCap,
  entitySubrequestBudgetExhausted,
  resolveSubrequestCtx,
  MIN_DIRECT_READ_SUBREQUESTS,
} from "./official-subrequest.js";
import {
  messageOfficialPricingIntent,
  entityPriceMaterialReady,
  fitSectionAroundSkuAnchor,
  isPlatformCatalogOrMarketingLanding,
  pickPriceFollowHref,
  isRejectedPlatformMarketingFinalUrl,
} from "./official-platform-price.js";
import {
  maxCalendarDateFromText,
  tierRank,
  isPublishQualityWeak,
} from "./official-web-static-extract.js";

export const GENERAL_FALLBACK_RESERVE_MS = 4000;
export const OFFICIAL_MIN_STEP_MS = 1500;

export class OfficialMultiEntitiesLeftError extends Error {
  constructor(message) {
    super(message);
    this.name = "OfficialMultiEntitiesLeftError";
  }
}
export const OFFICIAL_FETCH_MAX_MS = 7000;
export const OFFICIAL_MAX_DIRECT_ATTEMPTS = 4;

function searchResultsBlob(results) {
  const list = Array.isArray(results) ? results : [];
  return list
    .map((r) => [r && r.title, r && r.content, r && r.url].filter(Boolean).join(" "))
    .join("\n");
}

function computeConflictSwap(allResults, attempt, fi, candidates, budget) {
  const searchMaxDate = maxCalendarDateFromText(searchResultsBlob(allResults));
  const directMaxDate = maxCalendarDateFromText(attempt && attempt.text);
  const hasMoreCandidates = fi + 1 < candidates.length;
  const budgetOk = budget.remaining() >= OFFICIAL_MIN_STEP_MS;
  return (
    searchMaxDate != null &&
    (directMaxDate == null || searchMaxDate > directMaxDate) &&
    hasMoreCandidates &&
    budgetOk
  );
}

let directCompareOpts = null;

function compareOfficialDirectAttempts(a, b) {
  if (!a || !a.ok) return 1;
  if (!b || !b.ok) return -1;
  const opts = directCompareOpts;
  let genA = null;
  let genB = null;
  if (opts && opts.authoritativeQuestion) {
    const anchors = extractSeriesAnchors(opts.message, opts.entity);
    if (anchors.length) {
      genA = bestMainGenerationFromAttempt(a, opts.message, opts.entity);
      genB = bestMainGenerationFromAttempt(b, opts.message, opts.entity);
      if (genA != null && genB != null && genA !== genB) {
        return genB - genA;
      }
    }
  }
  const wA = isPublishQualityWeak(a);
  const wB = isPublishQualityWeak(b);
  if (wA !== wB) return wA ? 1 : -1;
  const da = maxCalendarDateFromText(a.text) || 0;
  const db = maxCalendarDateFromText(b.text) || 0;
  if (!wA && da !== db) return db - da;
  const tr = tierRank(a.materialTier) - tierRank(b.materialTier);
  if (tr !== 0) return -tr;
  const sc = scoreOfficialDirectUrl(a.url) - scoreOfficialDirectUrl(b.url);
  if (sc !== 0) return -sc;
  if (da !== db) return db - da;
  if (
    opts &&
    opts.authoritativeQuestion &&
    opts.officialDomain &&
    genA != null &&
    genB != null &&
    genA === genB
  ) {
    const rA = isOfficialSiteRootUrl(a.url, opts.officialDomain);
    const rB = isOfficialSiteRootUrl(b.url, opts.officialDomain);
    if (rA !== rB) return rB ? 1 : -1;
  }
  const ia = a._loopIdx != null ? a._loopIdx : 0;
  const ib = b._loopIdx != null ? b._loopIdx : 0;
  return ib - ia;
}

export function pickPrimaryDirectAttemptWithOpts(attempts, opts) {
  const prev = directCompareOpts;
  directCompareOpts = opts || null;
  try {
    return pickPrimaryDirectAttempt(attempts);
  } finally {
    directCompareOpts = prev;
  }
}

export function pickPrimaryDirectAttempt(attempts) {
  const list = (Array.isArray(attempts) ? attempts : []).filter((a) => a && a.ok);
  if (!list.length) return null;
  let pool = list;
  const opts = directCompareOpts;
  if (!opts || !opts.authoritativeQuestion) {
    const nonWeak = list.filter((a) => !isPublishQualityWeak(a));
    pool = nonWeak.length ? nonWeak : list;
  }
  const sorted = pool.slice().sort((a, b) => compareOfficialDirectAttempts(a, b));
  return sorted[0] || null;
}

function mergeRetainedDirectAttempts(attempts, uiLang, opts) {
  const seen = new Set();
  const list = [];
  for (let i = 0; i < (attempts || []).length; i++) {
    const a = attempts[i];
    if (!a || !a.ok || seen.has(a.url)) continue;
    seen.add(a.url);
    list.push({ ...a, _loopIdx: i });
  }
  list.sort((a, b) => compareOfficialDirectAttempts(a, b));
  const capped = list.slice(0, OFFICIAL_MAX_DIRECT_ATTEMPTS);
  const n = capped.length;
  if (!n) return { section: "", urls: [] };
  const perCap = Math.max(400, Math.floor(OFFICIAL_DIRECT_MAX_WITH_SEARCH / n));
  const skuAnchor = opts && opts.skuAnchor;
  const priceCompare = !!(opts && opts.priceCompare);
  let rows = capped.map((a) => {
    const full = formatOfficialDirectSection(a, uiLang);
    const part =
      priceCompare && skuAnchor
        ? fitSectionAroundSkuAnchor(full, perCap, skuAnchor)
        : trimSectionToCap(full, perCap);
    return { a, weak: isPublishQualityWeak(a), part };
  });
  let section = rows.map((r) => r.part).join("\n\n---\n\n");
  while (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH && rows.some((r) => r.weak)) {
    const wi = rows.findIndex((r) => r.weak);
    rows.splice(wi, 1);
    section = rows.map((r) => r.part).join("\n\n---\n\n");
  }
  if (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH) {
    section =
      priceCompare && skuAnchor
        ? fitSectionAroundSkuAnchor(section, OFFICIAL_DIRECT_MAX_WITH_SEARCH, skuAnchor)
        : trimSectionToCap(section, OFFICIAL_DIRECT_MAX_WITH_SEARCH);
  }
  return { section, urls: rows.map((r) => r.a.url) };
}

function allAttemptsPublishWeak(attempts) {
  const oks = (attempts || []).filter((a) => a && a.ok);
  return oks.length > 0 && oks.every((a) => isPublishQualityWeak(a));
}

function isDeepPageUrl(url) {
  try {
    const u = new URL(String(url || ""));
    if (hasDeepIdQuery(u.search)) return true;
    const segs = (u.pathname || "/").split("/").filter(Boolean);
    return lastSegmentLooksLikeId(segs[segs.length - 1] || "");
  } catch (e) {
    return false;
  }
}

function pickDeepPageFromSearch(deepUrls, searchResults, scoreOpts) {
  if (!deepUrls || !deepUrls.length) return null;
  let best = null;
  let bestDate = -1;
  let bestScore = -1e9;
  for (const url of deepUrls) {
    let rowText = url;
    for (const r of searchResults || []) {
      if (r && String(r.url).trim() === String(url).trim()) {
        rowText = [r.title, r.content, r.url].filter(Boolean).join(" ");
        break;
      }
    }
    const d = maxCalendarDateFromText(rowText) || 0;
    const sc = scoreOfficialDirectUrl(url, scoreOpts);
    if (d > bestDate || (d === bestDate && sc > bestScore)) {
      bestDate = d;
      bestScore = sc;
      best = url;
    }
  }
  return best || deepUrls[0];
}

function assembleAuthoritativeCandidates(pool, maxN, searchResults, scoreOpts) {
  const shallowOrdered = sortUrlsByRecencyScore(pool.slice(), scoreOpts);
  const deepUrls = pool.filter(isDeepPageUrl);
  const deepPick = pickDeepPageFromSearch(deepUrls, searchResults, scoreOpts);
  if (!deepPick || !deepUrls.length) {
    return shallowOrdered.slice(0, maxN);
  }
  const out = [];
  const seen = new Set();
  function push(u) {
    if (!u || seen.has(u) || out.length >= maxN) return;
    seen.add(u);
    out.push(u);
  }
  if (shallowOrdered[0]) push(shallowOrdered[0]);
  push(deepPick);
  for (const u of shallowOrdered) {
    if (out.length >= maxN) break;
    push(u);
  }
  let di = out.indexOf(deepPick);
  if (di > 1) {
    out.splice(di, 1);
    out.splice(Math.min(1, out.length), 0, deepPick);
  }
  return out.slice(0, maxN);
}

const OFFICIAL_ENTITY_STOPWORDS = new Set([
  "ai",
  "api",
  "app",
  "free",
  "model",
  "models",
  "chat",
  "cloud",
  "official",
  "website",
  "www",
  "com",
  "net",
  "org",
  "io",
  "inc",
  "ltd",
]);

const OFFICIAL_TEXT_KW = /官方|官网|official/i;

function extractEntityAsciiTokens(entity) {
  const parts = String(entity || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  if (!parts) return [];
  return parts.filter((t) => t.length >= 2 && !OFFICIAL_ENTITY_STOPWORDS.has(t));
}

function officialResultText(result) {
  const title = String((result && result.title) || "");
  const content = String((result && result.content) || "");
  return (title + " " + content).trim();
}

/** Tavily「official website」命中是否与 entity 相关（纯函数，可单测） */
export function isLikelyOfficialDiscoverResult(domain, entity, result) {
  const dom = String(domain || "").trim().toLowerCase();
  const ent = String(entity || "").trim();
  if (!dom || !ent) return false;
  if (isBlockedDiscoverPair(dom, ent)) return false;
  const textRaw = officialResultText(result);
  const text = textRaw.toLowerCase();
  const tokens = extractEntityAsciiTokens(ent);
  let domainRelated = false;
  if (tokens.length) {
    domainRelated = tokens.some((tok) => domainAsciiTokenMatch(dom, tok));
  }
  if (!domainRelated) {
    domainRelated = domainMatchesEntityBrand(dom, ent, textRaw);
  }
  if (domainRelated) {
    const textHit =
      tokens.some((tok) => text.includes(tok)) ||
      OFFICIAL_TEXT_KW.test(textRaw) ||
      domainMatchesEntityBrand(dom, ent, textRaw);
    if (!textHit) {
      const needSnippet = !tokens.some((tok) => domainAsciiTokenMatch(dom, tok));
      if (
        needSnippet &&
        !(
          OFFICIAL_TEXT_KW.test(textRaw) &&
          domainMatchesEntityBrand(dom, ent, textRaw)
        )
      ) {
        return false;
      }
    }
    return textHit;
  }
  if (OFFICIAL_TEXT_KW.test(textRaw) && domainMatchesEntityBrand(dom, ent, textRaw)) {
    return true;
  }
  if (!tokens.length && textRaw.includes(ent) && OFFICIAL_TEXT_KW.test(textRaw)) {
    return domainMatchesEntityBrand(dom, ent, textRaw);
  }
  return false;
}


export class WebsearchBudget {
  constructor(totalMs) {
    this.deadline = Date.now() + totalMs;
  }
  remaining() {
    return Math.max(0, this.deadline - Date.now());
  }
  canSpend(ms) {
    return this.remaining() >= ms;
  }
}



export function listOfficialFetchCandidates(
  planUrls,
  searchResults,
  domain,
  maxUrls,
  opts
) {
  const maxN = maxUrls != null ? maxUrls : 2;
  const authoritative = !!(opts && opts.authoritativeQuestion);
  const seen = new Set();
  const pool = [];
  function collect(raw) {
    const p = parseHttpUrl(raw, domain);
    if (!p) return;
    const key = String(p.url);
    if (seen.has(key)) return;
    seen.add(key);
    pool.push(key);
  }
  const dom = String(domain || "").trim();
  if (dom) collect("https://" + dom.replace(/^https?:\/\//, "").replace(/\/$/, "") + "/");
  const first = pickFirstOfficialUrl(planUrls, searchResults, domain);
  if (first) collect(first);
  for (const u of planUrls || []) collect(u);
  for (const r of searchResults || []) collect(r && r.url);
  if (!pool.length && dom) collect("https://" + dom + "/");
  if (authoritative && pool.length > 1) {
    const scoreOpts = authoritative ? { authoritativeQuestion: true } : null;
    return assembleAuthoritativeCandidates(pool, maxN, searchResults, scoreOpts);
  }
  const out = [];
  if (first && seen.has(first)) out.push(first);
  for (const u of pool) {
    if (out.length >= maxN) break;
    if (!out.includes(u)) out.push(u);
  }
  return out.slice(0, maxN);
}

export function officialHasMaterial(searchPacks, direct) {
  if (direct && direct.ok && direct.text) return true;
  const packs = Array.isArray(searchPacks) ? searchPacks : [];
  for (const p of packs) {
    if (p && p.ok && Array.isArray(p.results) && p.results.length > 0) return true;
  }
  return false;
}

export function officialOpDeadlineMs(budget, hasMaterial) {
  if (hasMaterial) return budget.deadline;
  const rem = budget.remaining() - GENERAL_FALLBACK_RESERVE_MS;
  if (rem < OFFICIAL_MIN_STEP_MS) return 0;
  return Date.now() + rem;
}

export function officialStepTimeoutMs(budget, hasMaterial, maxMs = 8000) {
  const ddl = officialOpDeadlineMs(budget, hasMaterial);
  if (!ddl) return 0;
  return Math.min(maxMs, Math.max(0, ddl - Date.now()));
}

export function computeEntityWallDeadlineMs(budget, entitiesLeft) {
  const poolMs = Math.max(0, budget.remaining() - GENERAL_FALLBACK_RESERVE_MS);
  const downstreamCount = Math.max(0, Number(entitiesLeft) - 1);
  const downstreamReserveMs = downstreamCount * OFFICIAL_MIN_STEP_MS;
  const entityPrimaryCapMs = Math.max(0, poolMs - downstreamReserveMs);
  return Math.min(budget.deadline, Date.now() + entityPrimaryCapMs);
}

function effectiveOpDeadlineMs(budget, hasMaterial, ctx) {
  const c = ctx && typeof ctx === "object" ? ctx : null;
  if (c && c.entitiesLeft != null && Number.isFinite(Number(c.entitiesLeft))) {
    const entLeft = Number(c.entitiesLeft);
    if (entLeft >= 1) {
      const wall = computeEntityWallDeadlineMs(budget, entLeft);
      const legacy = officialOpDeadlineMs(budget, hasMaterial);
      if (!legacy) return wall;
      return Math.min(legacy, wall);
    }
  }
  return officialOpDeadlineMs(budget, hasMaterial);
}

function effectiveStepTimeoutMs(budget, hasMaterial, maxMs, opts) {
  const ctx = opts && typeof opts === "object" ? opts : {};
  const ddl = effectiveOpDeadlineMs(budget, hasMaterial, ctx);
  if (!ddl) return 0;
  return Math.min(maxMs, Math.max(0, ddl - Date.now()));
}

function clampFetchCapMs(budget, ctx, capUpper) {
  const c = ctx && typeof ctx === "object" ? ctx : null;
  const wall =
    c && c.entitiesLeft != null && Number.isFinite(Number(c.entitiesLeft))
      ? computeEntityWallDeadlineMs(budget, Number(c.entitiesLeft))
      : budget.deadline;
  return Math.min(
    capUpper,
    Math.max(0, Math.min(budget.deadline, wall) - Date.now())
  );
}

async function discoverFromTavilyPack(env, ent, budget, opts, pack) {
  if (!pack.ok || !pack.results.length) return null;
  const passing = [];
  for (const r of pack.results) {
    const host = extractPublicHttpsHost(r.url);
    if (!host) continue;
    const dom = normalizeOfficialDomain(host);
    if (!dom) continue;
    if (!isLikelyOfficialDiscoverResult(dom, ent, r)) continue;
    const textRaw = officialResultText(r);
    const brandHit = domainMatchesEntityBrand(dom, ent, textRaw) ? 1 : 0;
    passing.push({ r, dom, brandHit });
  }
  passing.sort((a, b) => b.brandHit - a.brandHit);
  for (const { r, dom } of passing) {
    const dohTmo = effectiveStepTimeoutMs(budget, false, 2500, opts);
    if (dohTmo < 400) break;
    const v = await validatePublicHostname(dom, {
      fetchImpl: opts && opts.fetchImpl,
      deadlineMs: effectiveOpDeadlineMs(budget, false, opts),
      timeoutMs: dohTmo,
      subrequestCtx: opts,
    });
    if (v.ok) return { ok: true, domain: dom, sourceUrl: r.url };
  }
  return null;
}

export function buildDiscoverOfficialQueries(entity, brandPhrases) {
  const ent = String(entity || "").trim().slice(0, 80);
  const queries = [];
  const seenQ = new Set();
  function pushQuery(q) {
    const s = String(q || "").trim().slice(0, 200);
    const k = s.toLowerCase();
    if (!s || seenQ.has(k) || queries.length >= 3) return;
    seenQ.add(k);
    queries.push(s);
  }
  if (!ent) return queries;
  pushQuery(ent + " official website");
  for (const ph of officialDiscoverQueriesForEntity(ent)) {
    pushQuery(ph + " official website");
  }
  const extra = Array.isArray(brandPhrases) ? brandPhrases : [];
  for (const phrase of extra) {
    pushQuery(String(phrase || "").trim() + " official website");
  }
  return queries;
}


async function tryDiscoverBrandSeedDomains(env, ent, budget, opts) {
  const seeds = officialBrandSeedDomains(ent);
  for (const seed of seeds) {
    const dom = normalizeOfficialDomain(seed);
    if (!dom || !seedDomainMatchesEntity(ent, dom)) continue;
    if (entitySubrequestBudgetExhausted(opts)) break;
    const dohTmo = effectiveStepTimeoutMs(budget, false, 2500, opts);
    if (dohTmo < 400) break;
    const v = await validatePublicHostname(dom, {
      fetchImpl: opts && opts.fetchImpl,
      deadlineMs: effectiveOpDeadlineMs(budget, false, opts),
      timeoutMs: dohTmo,
      subrequestCtx: opts,
    });
    if (!v.ok) continue;
    const fetchCap = effectiveStepTimeoutMs(budget, false, 5000, opts);
    if (fetchCap < OFFICIAL_MIN_STEP_MS) continue;
    const probe = await fetchOfficialPage("https://" + dom + "/", dom, {
      deadlineMs: Date.now() + fetchCap,
      fetchImpl: opts && opts.fetchImpl,
      subrequestCtx: opts,
    });
    const gate = brandSeedRootRejectsDomainLock(probe, ent, dom);
    if (gate.reject) continue;
    return {
      ok: true,
      domain: dom,
      sourceUrl: "https://" + dom + "/",
      via: "brand_seed",
      rootJsShell: gate.reason === "brand_seed_root_js_shell",
    };
  }
  return null;
}

export function officialMultiMissingEntities(plans, perEntityHasSections, currentMessageVendors) {
  const list = Array.isArray(plans) ? plans : [];
  const current = Array.isArray(currentMessageVendors) ? currentMessageVendors : [];
  const has = perEntityHasSections && typeof perEntityHasSections === "object" ? perEntityHasSections : {};
  const constrained = [];
  for (const p of list) {
    const ent = p && p.entity;
    if (!ent) continue;
    if (current.length >= 1 && !current.includes(ent)) continue;
    constrained.push(ent);
  }
  const missing = [];
  for (const ent of constrained) {
    if (!has[ent]) missing.push(ent);
  }
  return missing;
}

export function evaluateOfficialMultiCompleteness(plans, perEntityHasSections, currentMessageVendors, anyMaterial) {
  const missing = officialMultiMissingEntities(plans, perEntityHasSections, currentMessageVendors);
  if (missing.length > 0) return { ok: false, missing };
  if (!anyMaterial) return { ok: false, missing: [] };
  return { ok: true, missing: [] };
}



function officialPathSearchTavily(env, q, tavilyOpts, subCtx) {
  if (subCtx && typeof subCtx.subrequestCount === "number") bumpSubrequests(subCtx, 1);
  else bumpFromOpts(tavilyOpts, 1);
  return searchTavily(env, q, tavilyOpts);
}

export async function discoverOfficialDomain(env, entity, budget, opts) {
  const ent = String(entity || "").trim().slice(0, 80);
  const searchTmo = effectiveStepTimeoutMs(budget, false, 8000, opts);
  if (!ent || searchTmo < OFFICIAL_MIN_STEP_MS) return { ok: false, error: "budget" };
  if (isJunkOfficialEntity(ent, null)) return { ok: false, error: "discover_invalid" };
  const seedHit = await tryDiscoverBrandSeedDomains(env, ent, budget, opts);
  if (seedHit) return seedHit;
  const queries = buildDiscoverOfficialQueries(ent, opts && opts.brandPhrases);
  for (const q of queries) {
    if (entitySubrequestBudgetExhausted(opts)) break;
    const tmo = effectiveStepTimeoutMs(budget, false, 8000, opts);
    if (tmo < OFFICIAL_MIN_STEP_MS) break;
    const pack = await officialPathSearchTavily(
      env,
      q,
      { skipRefine: true, maxResults: 5, timeoutMs: tmo },
      opts
    );
    const hit = await discoverFromTavilyPack(env, ent, budget, opts, pack);
    if (hit) return hit;
  }
  if (queries.length === 1) return { ok: false, error: "discover_empty" };
  return { ok: false, error: "discover_invalid" };
}



async function maybeFollowPlatformPriceLink(direct, ctx, plan, budget, skuAnchor, uiLang, notes) {
  if (!ctx || !ctx.isVendorOfficialPriceCompare || !skuAnchor || !direct || !direct.ok) {
    return direct;
  }
  if (entityPriceMaterialReady(direct.text, skuAnchor)) return direct;
  const links = direct.outboundLinks || [];
  if (!links.length) {
    if (!isPlatformCatalogOrMarketingLanding(direct, skuAnchor)) return direct;
    return direct;
  }
  let landingReg = "";
  try {
    landingReg = registrableDomain(new URL(direct.url).hostname);
  } catch (e) {
    return direct;
  }
  const picked = pickPriceFollowHref(links, { skuAnchor, landingRegistrable: landingReg });
  if (!picked || !picked.href) return direct;
  if (budget.remaining() < OFFICIAL_MIN_STEP_MS) return direct;
  const fetchCap = clampFetchCapMs(budget, ctx, OFFICIAL_FETCH_MAX_MS);
  if (fetchCap < OFFICIAL_MIN_STEP_MS) return direct;
  let lockHost = "";
  try {
    lockHost = new URL(picked.href).hostname;
  } catch (e) {
    return direct;
  }
  notes.push(
    uiLang === "en"
      ? "② Platform price follow: " + picked.href
      : "② 平台导流跟链：" + picked.href
  );
  const follow = await fetchOfficialPage(picked.href, lockHost, {
    deadlineMs: Date.now() + fetchCap,
    fetchImpl: ctx.fetchImpl,
    focusText: buildOfficialFetchFocus(ctx, plan) + " " + skuAnchor,
    skuAnchor,
    priceCompareMaterial: true,
    subrequestCtx: ctx,
  });
  const fReady = follow.ok && entityPriceMaterialReady(follow.text, skuAnchor);
  notes.push(
  uiLang === "en"
    ? "② follow_diag url=" +
      (follow.url || "") +
      " truncated=" +
      !!follow.truncated +
      " trim=" +
      (follow.htmlTrimMode || "none") +
      " plain_len=" +
      (follow.plainForSkuMergeLen || 0) +
      " ready=" +
      fReady
    : "② follow_diag url=" +
      (follow.url || "") +
      " truncated=" +
      !!follow.truncated +
      " trim=" +
      (follow.htmlTrimMode || "none") +
      " plain_len=" +
      (follow.plainForSkuMergeLen || 0) +
      " ready=" +
      fReady
  );
  if (!follow.ok) return direct;
  if (isRejectedPlatformMarketingFinalUrl(follow.url, landingReg)) return direct;
  if (!fReady) return direct;
  return follow;
}

function buildOfficialFetchFocus(ctx, plan) {
  const parts = [];
  if (ctx && ctx.message) parts.push(String(ctx.message));
  if (plan) {
    if (plan.entity) parts.push(String(plan.entity));
    if (Array.isArray(plan.queries)) parts.push(plan.queries.join(" "));
    if (plan.official_domain) parts.push(String(plan.official_domain));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 800);
}

async function coordTestOfficialSearchTavily(env, q, opts) {
  const hook = globalThis.__HZDV_COORD_TEST_OFFICIAL_SEARCH_TAVILY;
  if (typeof hook === "function") return hook(env, q, opts);
  const subCtx =
    opts && typeof opts.subrequestCount === "number"
      ? opts
      : opts && opts.subrequestCtx;
  return officialPathSearchTavily(env, q, opts, subCtx);
}

export async function runOfficialWebPath(env, plan, ctx) {
  if (ctx && ctx.requireEntitiesLeft === true) {
    const el = ctx.entitiesLeft;
    if (el == null || !Number.isFinite(el) || el < 1) {
      throw new OfficialMultiEntitiesLeftError("entitiesLeft required");
    }
  }
  const uiLang = ctx.uiLang || "zh";
  const replyLang = ctx.replyLang || uiLang;
  const budget = ctx.budget;
  const notes = ctx.notes;
  const official = {
    strategy: "official",
    domain: "",
    urls: [],
    fetched: null,
    fallback: false,
  };
  let domain = normalizeOfficialDomain(plan.official_domain);
  let rootJsShellKnown = false;
  if (!domain && plan.entity && effectiveStepTimeoutMs(budget, false, 8000, ctx) >= OFFICIAL_MIN_STEP_MS) {
    const brandPhrases = collectBrandDiscoverPhrases(
      ctx && ctx.message,
      ctx && ctx.history,
      [plan.entity]
    );
    const discOpts = { ...(ctx || {}), brandPhrases };
    if (ctx && typeof ctx === "object") discOpts.runCtx = ctx;
    const disc = await discoverOfficialDomain(env, plan.entity, budget, discOpts);
    if (disc.ok) {
      domain = disc.domain;
      rootJsShellKnown = !!disc.rootJsShell;
      notes.push(
        uiLang === "en"
          ? "② Official domain located: " + domain
          : "② 官网域名定位：" + domain
      );
    } else if (disc.error === "discover_invalid" || disc.error === "discover_empty") {
      notes.push(
        uiLang === "en"
          ? "② Official domain not verified → fallback Tavily"
          : "② 官网域名未确认 → 回落 Tavily"
      );
    }
  }
  official.domain = domain || "";
  if (!domain) {
    official.fallback = true;
    return { ok: false, official, officialSearchPacks: [], direct: null };
  }

  const searchPacks = [];
  const userMessage = String((ctx && ctx.message) || "");
  const authoritativeQ = isQuestionNeedsAuthoritativeAnswer(userMessage);
  let queries = buildOfficialSearchQueries(plan, userMessage);
  if (
    !authoritativeQ &&
    ((ctx && ctx.isVendorOfficialPriceCompare) ||
      messageOfficialPricingIntent(userMessage))
  ) {
    queries = replaceOfficialQueryWithPricing(queries, plan.entity);
  }
  let hasMaterial = false;
  for (const q of queries) {
    if (entitySubrequestBudgetExhausted(ctx)) break;
    const tmo = effectiveStepTimeoutMs(budget, hasMaterial, 8000, ctx);
    if (tmo < OFFICIAL_MIN_STEP_MS) break;
    const pack = await coordTestOfficialSearchTavily(env, q, {
      skipRefine: true,
      includeDomains: [domain],
      maxResults: Math.min(ctx.maxResults || 5, 5),
      searchDepth: ctx.searchDepth || "basic",
      timeoutMs: tmo,
      subrequestCtx: ctx,
    });
    searchPacks.push(pack);
    if (officialHasMaterial([pack], null)) hasMaterial = true;
  }
  if (searchPacks.some((p) => p.ok && p.results && p.results.length)) {
    notes.push(
      uiLang === "en"
        ? "② Official site search: " + searchPacks.filter((p) => p.ok).length + " query(ies)"
        : "② 官网检索：" + searchPacks.filter((p) => p.ok).length + " 次"
    );
  }

  const allResults = [];
  for (const p of searchPacks) {
    if (p && p.results) allResults.push(...p.results);
  }
  hasMaterial = officialHasMaterial(searchPacks, null);
  const filterOut = filterOfficialSearchPacks(searchPacks, domain);
  const filteredSearchPacks = filterOut.packs;
  if (filterOut.dropped > 0) {
    notes.push(
      uiLang === "en"
        ? "② Official search: dropped " + filterOut.dropped + " off-domain result(s)"
        : "② 官网检索：丢弃 " + filterOut.dropped + " 条域外结果"
    );
  }
  let candidates = listOfficialFetchCandidates(
    plan.official_urls,
    allResults,
    domain,
    OFFICIAL_MAX_DIRECT_ATTEMPTS,
    { authoritativeQuestion: authoritativeQ }
  );
  let direct = null;
  let directAttempts = [];
  let rootSubstantiveOk = false;
  directCompareOpts = authoritativeQ
    ? {
        authoritativeQuestion: true,
        message: userMessage,
        entity: plan.entity,
        officialDomain: domain,
      }
    : null;
  const fetchDeadline = effectiveOpDeadlineMs(budget, hasMaterial, ctx);
  const rootUrlKey = (u) => {
    try {
      const parsed = new URL(String(u || ""));
      return parsed.origin + (parsed.pathname || "/");
    } catch (e) {
      return String(u || "");
    }
  };
  const jsShellRootKeys = new Set();
  if (rootJsShellKnown) jsShellRootKeys.add(rootUrlKey("https://" + domain + "/"));
  const remainingSubrequestSlots = () => {
    const root = resolveSubrequestCtx(ctx);
    const count =
      root && typeof root.subrequestCount === "number" ? root.subrequestCount : 0;
    return entityOfficialSubrequestCap(ctx) - count;
  };
  // Only one direct read fits: score the pool first and skip a known
  // js_shell root instead of spending the last read on the empty shell.
  if (
    candidates.length > 1 &&
    remainingSubrequestSlots() < MIN_DIRECT_READ_SUBREQUESTS
  ) {
    let pool = candidates.slice();
    if (jsShellRootKeys.size) {
      const nonRoot = pool.filter(
        (u) => !jsShellRootKeys.has(rootUrlKey(u)) && !isOfficialSiteRootUrl(u, domain)
      );
      if (nonRoot.length) pool = nonRoot;
    }
    pool.sort(
      (a, b) =>
        scoreOfficialDirectUrl(b, { authoritativeQuestion: authoritativeQ }) -
        scoreOfficialDirectUrl(a, { authoritativeQuestion: authoritativeQ })
    );
    candidates = pool;
  }
  for (let fi = 0; fi < candidates.length; fi++) {
    if (budget.remaining() < OFFICIAL_MIN_STEP_MS) break;
    const fetchUrl = candidates[fi];
    if (!fetchUrl || !fetchDeadline) break;
    if (entitySubrequestBudgetExhausted(ctx)) break;
    if (
      remainingSubrequestSlots() < MIN_DIRECT_READ_SUBREQUESTS &&
      jsShellRootKeys.has(rootUrlKey(fetchUrl))
    ) {
      continue;
    }
    const fetchCap = clampFetchCapMs(budget, ctx, OFFICIAL_FETCH_MAX_MS);
    if (fetchCap < OFFICIAL_MIN_STEP_MS) break;
    if (fi > 0) {
      notes.push(
        uiLang === "en"
          ? "② Official direct read retry: " + fetchUrl
          : "② 官网直读重试：" + fetchUrl
      );
    }
    const t0 = Date.now();
    const skuAnchorLoop =
      ctx && ctx.priceCompareSkuAnchors && plan.entity
        ? ctx.priceCompareSkuAnchors[plan.entity]
        : null;
    const attempt = await fetchOfficialPage(fetchUrl, domain, {
      deadlineMs: Date.now() + fetchCap,
      fetchImpl: ctx.fetchImpl,
      focusText: buildOfficialFetchFocus(ctx, plan),
      skuAnchor: skuAnchorLoop || undefined,
      subrequestCtx: ctx,
    });
    const ms = Date.now() - t0;
    if (attempt.ok) {
      if (
        !officialDirectLandingEntityRelevant({
          url: attempt.url,
          text: attempt.text,
          entity: plan.entity,
          message: userMessage,
        })
      ) {
        notes.push(
          uiLang === "en"
            ? "② Official direct read skipped: redirect_unrelated"
            : "② 官网直读跳过：redirect_unrelated"
        );
        continue;
      }
      directAttempts.push(attempt);
      if (
        authoritativeQ &&
        isOfficialSiteRootUrl(attempt.url, domain) &&
        attempt.materialTier === "substantive" &&
        !isPublishQualityWeak(attempt)
      ) {
        rootSubstantiveOk = true;
      }
      const conflictSwap = computeConflictSwap(allResults, attempt, fi, candidates, budget);
      const shouldStopDirectLoop =
        attempt.materialTier === "substantive" &&
        conflictSwap === false &&
        (!authoritativeQ ||
          rootSubstantiveOk ||
          isOfficialSiteRootUrl(attempt.url, domain));
      if (!shouldStopDirectLoop) {
        const why =
          attempt.materialTier !== "substantive"
            ? uiLang === "en"
              ? "tier=" + (attempt.materialTier || "snippet")
              : "档位=" + (attempt.materialTier || "snippet")
            : authoritativeQ &&
                !rootSubstantiveOk &&
                !isOfficialSiteRootUrl(attempt.url, domain)
              ? uiLang === "en"
                ? "root_not_substantive_yet"
                : "根未达标继续"
              : uiLang === "en"
                ? "conflict_swap"
                : "检索日期新于直读";
        notes.push(
          uiLang === "en"
            ? "② Official direct read continue: " + why
            : "② 官网直读继续：" + why
        );
        continue;
      }
      direct = pickPrimaryDirectAttempt(directAttempts) || attempt;
      if (direct) {
        official.fetched = { url: direct.url, fetchedAt: direct.fetchedAt, ms };
      }
      const homeOnly =
        !officialHasMaterial(searchPacks, null) &&
        String(direct.url).replace(/\/$/, "") === "https://" + domain;
      notes.push(
        uiLang === "en"
          ? homeOnly
            ? "② Official homepage read (search empty): 1 page (" + ms + "ms)"
            : "② Official direct read: 1 page (" + ms + "ms)"
          : homeOnly
            ? "② 站内检索空 → 直读官网首页（" + ms + "ms）"
            : "② 官网直读：1 页（" + ms + "ms）"
      );
      break;
    }
    if (
      attempt.error === "js_shell" &&
      isOfficialSiteRootUrl(attempt.url || fetchUrl, domain)
    ) {
      jsShellRootKeys.add(rootUrlKey(attempt.url || fetchUrl));
    }
    notes.push(
      uiLang === "en"
        ? "② Official direct read skipped: " + (attempt.error || "fail")
        : "② 官网直读跳过：" + (attempt.error || "失败")
    );
  }
  const skuAnchor =
    ctx && ctx.priceCompareSkuAnchors && plan.entity
      ? ctx.priceCompareSkuAnchors[plan.entity]
      : null;
  if (!direct && directAttempts.length) {
    direct = pickPrimaryDirectAttempt(directAttempts);
    if (direct) {
      official.fetched = {
        url: direct.url,
        fetchedAt: direct.fetchedAt,
        ms: 0,
      };
    }
  }
  let followSucceeded = false;
  const baseForFollow =
    direct || (directAttempts.length ? pickPrimaryDirectAttempt(directAttempts) : null);
  if (baseForFollow && ctx && ctx.isVendorOfficialPriceCompare && skuAnchor) {
    const followed = await maybeFollowPlatformPriceLink(
      baseForFollow,
      ctx,
      plan,
      budget,
      skuAnchor,
      uiLang,
      notes
    );
    if (
      followed &&
      followed.ok &&
      followed !== baseForFollow &&
      entityPriceMaterialReady(followed.text, skuAnchor)
    ) {
      followSucceeded = true;
      directAttempts = [followed];
      direct = followed;
    }
  }

  const domainLine = formatOfficialDomainLine(domain, uiLang);
  let directSection = "";
  if (allAttemptsPublishWeak(directAttempts) && !followSucceeded) {
    direct = null;
    official.directReadEligible = false;
    official.urls = [];
  } else if (directAttempts.length) {
    const merged = mergeRetainedDirectAttempts(directAttempts, uiLang, {
      priceCompare: !!(ctx && ctx.isVendorOfficialPriceCompare),
      skuAnchor:
        ctx && ctx.isVendorOfficialPriceCompare && skuAnchor ? skuAnchor : null,
    });
    directSection = merged.section;
    official.urls = merged.urls;
    official.directReadEligible = true;
    direct = pickPrimaryDirectAttempt(directAttempts) || direct;
  } else {
    official.directReadEligible = false;
    official.urls = [];
  }
  let searchSection = formatOfficialSearchSection(filteredSearchPacks, uiLang, domain, {
    sortByRecencyScore: authoritativeQ,
  });
  if (domainLine) {
    if (directSection) {
      directSection = domainLine + "\n\n" + directSection;
    } else if (searchSection) {
      let disclaimer = formatOfficialNoDirectDisclaimer(uiLang);
      if (!direct && candidates.length) {
        disclaimer +=
          uiLang === "en"
            ? " All direct-read candidates failed or only generic page descriptions (no publish body)."
            : " 直读候选均未读到可引用发布正文（或仅为站点通用描述）。";
      }
      searchSection = disclaimer + "\n\n" + domainLine + "\n\n" + searchSection;
    }
  }
  if (!domainLine || (!directSection && !searchSection)) {
    official.fallback = true;
    return { ok: false, official, officialSearchPacks: searchPacks, direct };
  }
  const hasOfficial = !!(directSection || searchSection);
  if (!hasOfficial) {
    official.fallback = true;
    return { ok: false, official, officialSearchPacks: searchPacks, direct };
  }

  return {
    ok: true,
    official,
    officialSearchPacks: searchPacks,
    direct,
    partialSections: { directSection, searchSection, replyLang },
  };
}

export async function runGeneralTavily(env, message, ctx) {
  return searchTavily(env, message, {
    maxResults: ctx.maxResults,
    searchDepth: ctx.searchDepth,
    timeoutMs: Math.min(10000, ctx.budget.remaining()),
    rules: ctx.refineRules,
  });
}

export function buildWebCtxFromParts(officialParts, generalPack, replyLang, uiLang, opts) {
  const generalSection = generalPack && generalPack.ok ? formatWebContext(generalPack, replyLang) : "";
  if (officialParts && opts && opts.priceCompare) {
    const directParts =
      opts.directPartsByEntity ||
      parseEntityTaggedDirectParts(officialParts.directSection || "");
    const pc = assemblePriceCompareWebCtxFromParts({
      reservedPrefix: opts.reservedPrefix || "",
      directParts,
      searchSection: officialParts.searchSection || "",
      skuAnchorsByEntity: opts.skuAnchorsByEntity || {},
      cap: WEB_CTX_HARD_CAP,
      fitSectionAroundSkuAnchor,
    });
    return joinWebCtxSections([pc, generalSection].filter(Boolean));
  }
  const sections = [];
  if (officialParts) {
    const balanced = balanceOfficialWebCtxSections(
      officialParts.directSection,
      officialParts.searchSection
    );
    if (balanced.directSection) sections.push(balanced.directSection);
    if (balanced.searchSection) sections.push(balanced.searchSection);
  }
  if (generalSection) sections.push(generalSection);
  return assembleWebCtxHardCap(sections, WEB_CTX_HARD_CAP);
}
