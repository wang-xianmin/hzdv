/**
 * 档2 材料标记解析、权威问句信号、decide 确定性护栏（禁止厂商/站点写死表）。
 */

import { parseHttpUrl } from "./official-web-guard.js";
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
  for (const u of extractMaterialUrls(webCtx)) {
    if (failed.has(u)) continue;
    const p = parseHttpUrl(u, "");
    if (p) return p.url;
  }
  return "";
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