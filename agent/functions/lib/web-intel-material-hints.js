/**
 * 档2 材料标记解析、权威问句信号、decide 确定性护栏（禁止厂商/站点写死表）。
 */

import { parseHttpUrl, isOfficialSiteRootUrl } from "./official-web-guard.js";
import { parseOfficialDomainFromWebCtx } from "./official-web-ctx.js";
import { normalizePendingQuery } from "./web-intel-loop-store.js";

export const OPEN_FAILED_BLOCK_ZH = "【调研·打开失败】";
export const OPEN_FAILED_BLOCK_EN = "Open failed URLs";
export const INSUFFICIENT_MARK_ZH = "【联网材料不足】";
export const INSUFFICIENT_MARK_EN = "[Web material insufficient]";
export const MAX_OPEN_FAILED_URLS = 8;

export function parseWebCtxMaterialFlags(webCtx) {
  const s = String(webCtx || "");
  return {
    hasOfficialDirectSection:
      /【官网直查】/.test(s) || /\[Official direct read\]/i.test(s),
    hasOfficialSearchSection:
      /【官网搜索】/.test(s) || /\[Official site search\]/i.test(s),
    hasDisclaimer:
      /【材料说明】/.test(s) || /\[Web material note\]/i.test(s),
    hasInsufficientMark:
      s.includes(INSUFFICIENT_MARK_ZH) || s.includes(INSUFFICIENT_MARK_EN),
  };
}

export function isQuestionNeedsAuthoritativeAnswer(message) {
  const m = String(message || "").trim();
  if (!m) return false;
  if (
    /旗舰|最新|当前|现行|主打|顶配|哪一[档个款]|哪款|哪个型号|哪一版/i.test(m)
  )
    return true;
  if (
    /\b(flagship|latest|current|newest|top[- ]?tier|which model)\b/i.test(m)
  )
    return true;
  return false;
}

export function parseOpenFailedUrls(webCtx) {
  const s = String(webCtx || "");
  const out = [];
  const seen = new Set();
  let inBlock = false;
  for (const raw of s.split("\n")) {
    const t = raw.trim();
    if (t === OPEN_FAILED_BLOCK_ZH || /^Open failed URLs/i.test(t)) {
      inBlock = true;
      continue;
    }
    if (!inBlock) continue;
    if (t.startsWith("【") && !/^https?:\/\//i.test(t)) break;
    if (!t) continue;
    const url = t.replace(/^[-*]\s*/, "").trim();
    if (/^https:\/\//i.test(url) && !seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }
  return out;
}

const DIRECT_SECTION_START_ZH = "【官网直查】";
const DIRECT_SECTION_START_EN = /\[Official direct read\]/i;
const WEB_CTX_SECTION_BREAK =
  /^(【官网搜索】|【材料说明】|【联网材料不足】|\[Official site search\]|\[Web material note\]|\[Web material insufficient\])/;

export function extractOfficialDirectReadUrls(webCtx) {
  const s = String(webCtx || "");
  const out = [];
  const seen = new Set();
  function add(rawUrl) {
    let url = String(rawUrl || "").trim();
    if (!url) return;
    url = url.split(/\s+fetchedAt=/i)[0].trim();
    if (!/^https:\/\//i.test(url)) return;
    if (!seen.has(url)) {
      seen.add(url);
      out.push(url);
    }
  }

  const inlineRe =
    /(?:【官网直查】URL：|\[Official direct read\]\s*URL:)\s*(https:\/\/\S+)/gi;
  let m;
  while ((m = inlineRe.exec(s))) {
    add(m[1]);
  }

  const lines = s.split("\n");
  let inDirect = false;
  for (const raw of lines) {
    const t = raw.trim();
    if (/^【官网直查】URL：/.test(t) || /^\[Official direct read\]\s*URL:/i.test(t)) {
      inDirect = true;
      const lm = /(https:\/\/\S+)/.exec(t);
      if (lm) add(lm[1]);
      continue;
    }
    if (!inDirect) {
      if (t === DIRECT_SECTION_START_ZH || /^\[Official direct read\]\s*$/i.test(t)) {
        inDirect = true;
      }
      continue;
    }
    if (WEB_CTX_SECTION_BREAK.test(t)) break;
    if (t === "---") continue;
    const um =
      /^URL:\s*(https:\/\/\S+)/i.exec(t) || /^URL：\s*(https:\/\/\S+)/.exec(t);
    if (um) add(um[1]);
  }
  return out;
}

export function officialRootAlreadyInDirectRead(webCtx, officialDomain) {
  const dom = String(officialDomain || "").trim();
  if (!dom) return false;
  return extractOfficialDirectReadUrls(webCtx).some((u) =>
    isOfficialSiteRootUrl(u, dom)
  );
}

export function extractMaterialUrls(webCtx) {
  const s = String(webCtx || "");
  const out = [];
  const seen = new Set();
  const re = /(?:^|\n)URL:\s*(https:\/\/[^\s]+)/gi;
  let m;
  while ((m = re.exec(s))) {
    const u = m[1].trim();
    if (!seen.has(u)) {
      seen.add(u);
      out.push(u);
    }
  }
  return out;
}

export function pickNextOpenCandidate(webCtx) {
  const failed = new Set(parseOpenFailedUrls(webCtx));
  const dom = parseOfficialDomainFromWebCtx(webCtx);
  let root = null;
  let rootDone = false;
  if (dom) {
    root = parseHttpUrl("https://" + dom + "/", dom);
    rootDone = officialRootAlreadyInDirectRead(webCtx, dom);
    if (root && !failed.has(root.url) && !rootDone) return root.url;
  }
  for (const u of extractMaterialUrls(webCtx)) {
    if (failed.has(u)) continue;
    if (dom && isOfficialSiteRootUrl(u, dom) && (rootDone || (root && !failed.has(root.url)))) continue;
    const p = parseHttpUrl(u, dom || "");
    if (p) return p.url;
    return u;
  }
  return "";
}


const TIER_WORD_RANK = { ultra: 3, max: 2, pro: 1 };

export function extractSeriesAnchors(message, entity) {
  const raw = `${String(entity || "")} ${String(message || "")}`;
  const anchors = [];
  const re = /\b([A-Za-z][A-Za-z0-9]{1,24})\b/g;
  let m;
  while ((m = re.exec(raw))) {
    const w = m[1];
    if (/^(flagship|latest|current|which|model|series|the|and)$/i.test(w)) continue;
    if (!anchors.some((a) => a.toLowerCase() === w.toLowerCase())) anchors.push(w);
  }
  return anchors;
}

export function bestMainGenerationFromAttempt(attempt, message, entity) {
  const anchors = extractSeriesAnchors(message, entity);
  if (!anchors.length) return null;
  const text = String((attempt && attempt.text) || "");
  let skus = extractTieredSkuCandidates(text, anchors);
  skus = skus.filter((s) =>
    anchors.some((a) => s.sku.toLowerCase().includes(a.toLowerCase()))
  );
  if (!skus.length) return null;
  const maxRank = Math.max(...skus.map((s) => TIER_WORD_RANK[s.tier] || 0));
  const top = skus.filter((s) => (TIER_WORD_RANK[s.tier] || 0) === maxRank);
  const gens = top.map((s) => s.gen).filter((g) => g != null);
  if (!gens.length) return null;
  return Math.max(...gens);
}

export function parseSkuMainGeneration(skuFragment) {
  const m = String(skuFragment || "").match(/(\d+(?:\.\d+)?)/);
  return m ? parseFloat(m[1]) : null;
}

const DEPRECATED_NEAR_RE =
  /deprecated|deprecat|下架|已下线|停用|no longer available|\beol\b/i;

export function isSkuMarkedDeprecatedInContext(text, sku) {
  const blob = String(text || "");
  const needle = String(sku || "");
  if (!needle) return false;
  const idx = blob.toLowerCase().indexOf(needle.toLowerCase());
  if (idx < 0) return false;
  const lineStart = blob.lastIndexOf("\n", idx) + 1;
  let lineEnd = blob.indexOf("\n", idx + needle.length);
  if (lineEnd < 0) lineEnd = blob.length;
  const line = blob.slice(lineStart, lineEnd);
  if (/available|可用|current|当前可/i.test(line)) return false;
  return DEPRECATED_NEAR_RE.test(line);
}

export function extractVersionedModelSkus(text, anchors) {
  const found = [];
  for (const anchor of anchors) {
    const esc = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `${esc}[- ]?(\\d+(?:\\.\\d+)?)(?:[Tt]|-(?:flash|instruct|thinking|ultra|max|pro))?\\b`,
      "gi"
    );
    let m;
    while ((m = re.exec(text))) {
      const sku = m[0];
      let tier = "flash";
      const sfx = (m[2] || "").toLowerCase();
      if (["flash", "instruct", "thinking", "ultra", "max", "pro"].includes(sfx)) tier = sfx;
      if (!found.some((f) => f.sku.toLowerCase() === sku.toLowerCase())) {
        found.push({
          sku,
          tier,
          gen: parseSkuMainGeneration(sku),
          anchor,
        });
      }
    }
  }
  return found;
}

function extractTieredSkuCandidates(text, anchors) {
  const found = [];
  for (const anchor of anchors) {
    const esc = anchor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`${esc}(\\d+(?:\\.\\d+)?)?[- ]?(Ultra|Max|Pro)\\b`, "gi");
    let m;
    while ((m = re.exec(text))) {
      const sku = m[0];
      const tier = String(m[2]).toLowerCase();
      if (!found.some((f) => f.sku.toLowerCase() === sku.toLowerCase())) {
        found.push({
          sku,
          tier,
          gen: parseSkuMainGeneration(sku),
          anchor: anchor,
        });
      }
    }
  }
  return found;
}

/**
 * 权威问、无【官网直查】时，摘要是否允许点名 SKU（非众数、锚对齐、世代比价）。
 */
function resolveAuthoritativeNamedSkuCore({
  message,
  webCtx,
  entity,
  requireNoDirectSection,
}) {
  const flags = parseWebCtxMaterialFlags(webCtx);
  if (!isQuestionNeedsAuthoritativeAnswer(message)) {
    return { allow: false, reason: "not_authoritative" };
  }
  if (requireNoDirectSection && flags.hasOfficialDirectSection) {
    return { allow: false, reason: "has_direct" };
  }
  if (flags.hasInsufficientMark) {
    return { allow: false, reason: "insufficient" };
  }
  if (
    !flags.hasOfficialSearchSection &&
    !flags.hasDisclaimer &&
    !flags.hasOfficialDirectSection
  ) {
    return { allow: false, reason: "no_search" };
  }
  const anchors = extractSeriesAnchors(message, entity);
  if (!anchors.length) return { allow: false, reason: "no_anchor" };

  const text = String(webCtx || "");
  let tierSkus = extractTieredSkuCandidates(text, anchors).filter((s) =>
    anchors.some((a) => s.sku.toLowerCase().includes(a.toLowerCase()))
  );
  let verSkus = extractVersionedModelSkus(text, anchors).filter((s) =>
    anchors.some((a) => s.sku.toLowerCase().includes(a.toLowerCase()))
  );
  tierSkus = tierSkus.filter((s) => !isSkuMarkedDeprecatedInContext(text, s.sku));
  verSkus = verSkus.filter((s) => !isSkuMarkedDeprecatedInContext(text, s.sku));

  if (tierSkus.length) {
    let skus = tierSkus;
    const maxRank = Math.max(...skus.map((s) => TIER_WORD_RANK[s.tier] || 0));
    let top = skus.filter((s) => (TIER_WORD_RANK[s.tier] || 0) === maxRank);
    if (!top.length) return { allow: false, reason: "no_tier" };
    const dualFlagship =
      /当前旗舰|并列旗舰|current flagship|both flagship/i.test(text) && top.length >= 2;
    if (dualFlagship) {
      const gens = top.map((s) => s.gen).filter((g) => g != null);
      if (gens.length >= 2 && Math.max(...gens) === Math.min(...gens)) {
        return { allow: false, reason: "flagship_conflict" };
      }
    }
    top.sort((a, b) => (b.gen ?? -1) - (a.gen ?? -1));
    const chosen = top[0];
    if (top.length >= 2 && chosen.gen == null && top[1].gen == null) {
      return { allow: false, reason: "incomparable" };
    }
    return { allow: true, chosenSku: chosen.sku, reason: "ok" };
  }

  if (verSkus.length) {
    verSkus.sort((a, b) => (b.gen ?? -1) - (a.gen ?? -1));
    return { allow: true, chosenSku: verSkus[0].sku, reason: "ok_versioned" };
  }

  if (/最强|顶级|领先|flagship|top[- ]?tier/i.test(text) && !/\b(Ultra|Max|Pro)\b/i.test(text)) {
    return { allow: false, reason: "superlative_only" };
  }
  return { allow: false, reason: "no_tier_sku" };
}

export function resolveAuthoritativeNamedSku({ message, webCtx, entity }) {
  return resolveAuthoritativeNamedSkuCore({
    message,
    webCtx,
    entity,
    requireNoDirectSection: false,
  });
}

export function officialSearchAllowsNamedSku({ message, webCtx, entity }) {
  return resolveAuthoritativeNamedSkuCore({
    message,
    webCtx,
    entity,
    requireNoDirectSection: true,
  });
}

/** B2：直读落地页是否与问句/entity 锚相关 */
export function officialDirectLandingEntityRelevant({ url, text, entity, message }) {
  const anchors = [
    ...extractSeriesAnchors(message, ""),
    ...extractSeriesAnchors("", entity),
  ];
  const uniq = [];
  for (const a of anchors) {
    if (!uniq.some((u) => u.toLowerCase() === a.toLowerCase())) uniq.push(a);
  }
  if (!uniq.length) return true;
  const blob = (`${url || ""} ${text || ""}`).toLowerCase();
  const path = String(url || "").toLowerCase();
  if (/lingma|tongyi-lingma|通义灵码/.test(path) && uniq.some((a) => /^qwen$/i.test(a))) {
    return false;
  }
  return uniq.some((a) => blob.includes(a.toLowerCase()));
}

/**
 * LLM 决策之后应用；必要时将 stop 改写为 search/open。
 */
export function enforceIntelDecisionGuard(input) {
  const decision = input && input.decision ? input.decision : {};
  const message = String((input && input.message) || "");
  const webCtx = String((input && input.webCtx) || "");
  const stepCount = Number(input && input.stepCount) || 0;
  const maxSteps = Number(input && input.maxSteps) || 4;

  const flags = parseWebCtxMaterialFlags(webCtx);
  let action = String(decision.action || "stop").toLowerCase();
  let query = decision.query != null ? String(decision.query) : "";
  let url = decision.url != null ? String(decision.url) : "";
  let reason = decision.reason != null ? String(decision.reason) : "";

  if (
    action === "stop" &&
    !flags.hasOfficialDirectSection &&
    isQuestionNeedsAuthoritativeAnswer(message)
  ) {
    const stepsLeft = maxSteps - stepCount;
    if (stepsLeft <= 1) {
      return {
        action: "stop",
        query: "",
        url: "",
        reason: reason || "insufficient_authoritative",
        guarded: true,
      };
    }
    const openUrl = pickNextOpenCandidate(webCtx);
    if (openUrl) {
      return {
        action: "open",
        query: "",
        url: openUrl,
        reason: "guard_open_no_direct",
        guarded: true,
      };
    }
    const q = normalizePendingQuery(message);
    return {
      action: "search",
      query: q || message.slice(0, 200),
      url: "",
      reason: "guard_search_no_direct",
      guarded: true,
    };
  }

  if (action === "open" && url && isQuestionNeedsAuthoritativeAnswer(message)) {
    const dom = parseOfficialDomainFromWebCtx(webCtx);
    const stepsLeft = maxSteps - stepCount;
    if (dom && stepsLeft > 1 && !officialRootAlreadyInDirectRead(webCtx, dom)) {
      const parsedOpen = parseHttpUrl(url, dom);
      if (parsedOpen && !isOfficialSiteRootUrl(parsedOpen.url, dom)) {
        const root = parseHttpUrl("https://" + dom + "/", dom);
        const failedRoot = parseOpenFailedUrls(webCtx);
        if (root && !failedRoot.includes(root.url)) {
          return {
            action: "open",
            query: "",
            url: root.url,
            reason: "guard_open_root_before_deep",
            guarded: true,
          };
        }
      }
    }
  }

  if (action === "open" && url) {
    const failed = parseOpenFailedUrls(webCtx);
    const parsed = parseHttpUrl(url, "");
    const canonical = parsed ? parsed.url : url;
    if (failed.includes(canonical)) {
      const alt = pickNextOpenCandidate(webCtx);
      if (alt) {
        return {
          action: "open",
          query: "",
          url: alt,
          reason: "guard_skip_failed_url",
          guarded: true,
        };
      }
      const q = normalizePendingQuery(message);
      return {
        action: "search",
        query: q || message.slice(0, 200),
        url: "",
        reason: "guard_open_to_search",
        guarded: true,
      };
    }
  }

  return { action, query, url, reason, guarded: false };
}