import { searchTavily, formatWebContext } from "./tavily.js";
import {
  normalizeOfficialDomain,
  validatePublicHostname,
} from "./official-web-guard.js";
import {
  extractPublicHttpsHost,
  fetchOfficialPage,
  pickFirstOfficialUrl,
} from "./official-web-fetch.js";
import {
  assembleWebCtxHardCap,
  formatOfficialDirectSection,
  formatOfficialSearchSection,
  WEB_CTX_HARD_CAP,
} from "./official-web-ctx.js";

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

export async function discoverOfficialDomain(env, entity, budget, opts) {
  const ent = String(entity || "").trim().slice(0, 80);
  if (!ent || !budget.canSpend(6000)) return { ok: false, error: "budget" };
  const pack = await searchTavily(env, ent + " official website", {
    skipRefine: true,
    maxResults: 5,
    timeoutMs: Math.min(8000, budget.remaining()),
  });
  if (!pack.ok || !pack.results.length) return { ok: false, error: "discover_empty" };
  for (const r of pack.results) {
    if (!budget.canSpend(800)) break;
    const host = extractPublicHttpsHost(r.url);
    if (!host) continue;
    const dom = normalizeOfficialDomain(host);
    if (!dom) continue;
    const v = await validatePublicHostname(dom, {
      fetchImpl: opts && opts.fetchImpl,
      deadlineMs: Date.now() + Math.min(2500, Math.max(0, budget.remaining() - 200)),
    });
    if (v.ok) return { ok: true, domain: dom, sourceUrl: r.url };
  }
  return { ok: false, error: "discover_invalid" };
}

export async function runOfficialWebPath(env, plan, ctx) {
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
  if (!domain && plan.entity && budget.canSpend(7000)) {
    const disc = await discoverOfficialDomain(env, plan.entity, budget, ctx);
    if (disc.ok) {
      domain = disc.domain;
      notes.push(
        uiLang === "en"
          ? "② Official domain located: " + domain
          : "② 官网域名定位：" + domain
      );
    }
  }
  official.domain = domain || "";
  if (!domain) {
    official.fallback = true;
    return { ok: false, official, officialSearchPacks: [], direct: null };
  }

  const searchPacks = [];
  const queries = (plan.queries || []).slice(0, 2);
  for (const q of queries) {
    if (!budget.canSpend(5000)) break;
    const pack = await searchTavily(env, q, {
      skipRefine: true,
      includeDomains: [domain],
      maxResults: Math.min(ctx.maxResults || 5, 5),
      searchDepth: ctx.searchDepth || "basic",
      timeoutMs: Math.min(8000, budget.remaining()),
    });
    searchPacks.push(pack);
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
  const fetchUrl = pickFirstOfficialUrl(plan.official_urls, allResults, domain);
  let direct = null;
  if (fetchUrl && budget.canSpend(2000)) {
    const t0 = Date.now();
    direct = await fetchOfficialPage(fetchUrl, domain, {
      deadlineMs: budget.deadline,
      fetchImpl: ctx.fetchImpl,
    });
    const ms = Date.now() - t0;
    if (direct.ok) {
      official.urls = [direct.url];
      official.fetched = { url: direct.url, fetchedAt: direct.fetchedAt, ms };
      notes.push(
        uiLang === "en"
          ? "② Official direct read: 1 page (" + ms + "ms)"
          : "② 官网直读：1 页（" + ms + "ms）"
      );
    } else {
      notes.push(
        uiLang === "en"
          ? "② Official direct read skipped: " + (direct.error || "fail")
          : "② 官网直读跳过：" + (direct.error || "失败")
      );
      direct = null;
    }
  }

  const directSection = formatOfficialDirectSection(direct, uiLang);
  const searchSection = formatOfficialSearchSection(searchPacks, uiLang);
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

export function buildWebCtxFromParts(officialParts, generalPack, replyLang, uiLang) {
  const generalSection = generalPack && generalPack.ok ? formatWebContext(generalPack, replyLang) : "";
  const sections = [];
  if (officialParts) {
    if (officialParts.directSection) sections.push(officialParts.directSection);
    if (officialParts.searchSection) sections.push(officialParts.searchSection);
  }
  if (generalSection) sections.push(generalSection);
  return assembleWebCtxHardCap(sections, WEB_CTX_HARD_CAP);
}