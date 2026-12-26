/**
 * 档2 loop webCtx 前缀块：材料不足、打开失败 URL（硬帽保前缀）。
 */

import { assembleWebCtxHardCap, WEB_CTX_HARD_CAP } from "./official-web-ctx.js";
import {
  INSUFFICIENT_MARK_EN,
  INSUFFICIENT_MARK_ZH,
  MAX_OPEN_FAILED_URLS,
  OPEN_FAILED_BLOCK_EN,
  OPEN_FAILED_BLOCK_ZH,
  parseOpenFailedUrls,
  parseWebCtxMaterialFlags,
  isQuestionNeedsAuthoritativeAnswer,
} from "./web-intel-material-hints.js";
import { parseHttpUrl } from "./official-web-guard.js";

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function formatWebIntelInsufficientLine(uiLang) {
  if (uiLang === "en") {
    return (
      INSUFFICIENT_MARK_EN +
      " Official page body was not read; existing snippets do not authoritatively answer this question."
    );
  }
  return (
    INSUFFICIENT_MARK_ZH +
    " 未读到官网正文，现有摘要不足以权威回答该问题。"
  );
}

export function stripWebIntelInsufficientMark(webCtx) {
  let s = String(webCtx || "");
  s = s.replace(
    new RegExp(escapeRegExp(INSUFFICIENT_MARK_ZH) + "[^\n]*\n?", "g"),
    ""
  );
  s = s.replace(
    new RegExp(escapeRegExp(INSUFFICIENT_MARK_EN) + "[^\n]*\n?", "gi"),
    ""
  );
  return s.trim();
}

function stripOpenFailedBlock(webCtx) {
  const lines = String(webCtx || "").split("\n");
  const out = [];
  let skip = false;
  for (const line of lines) {
    const t = line.trim();
    if (t === OPEN_FAILED_BLOCK_ZH || /^Open failed URLs/i.test(t)) {
      skip = true;
      continue;
    }
    if (skip) {
      if (t.startsWith("【") && !/^https?:\/\//i.test(t)) {
        skip = false;
        out.push(line);
      } else if (/^https:\/\//i.test(t)) {
        continue;
      } else if (!t) {
        continue;
      } else {
        skip = false;
        out.push(line);
      }
      continue;
    }
    out.push(line);
  }
  return out.join("\n").trim();
}

export function stripIntelTransientBlocks(webCtx) {
  return stripOpenFailedBlock(stripWebIntelInsufficientMark(webCtx));
}

function formatOpenFailedBlock(urls, uiLang) {
  const list = Array.isArray(urls) ? urls : [];
  if (!list.length) return "";
  const head = uiLang === "en" ? OPEN_FAILED_BLOCK_EN : OPEN_FAILED_BLOCK_ZH;
  return head + "\n" + list.map((u) => String(u).trim()).join("\n");
}

export function appendOpenFailedUrlBlock(webCtx, url, uiLang) {
  const parsed = parseHttpUrl(String(url || ""), "");
  const canonical = parsed ? parsed.url : String(url || "").trim();
  if (!canonical) return String(webCtx || "");

  const base = stripIntelTransientBlocks(webCtx);
  const existing = parseOpenFailedUrls(base);
  if (!existing.includes(canonical)) existing.push(canonical);
  const deduped = [...new Set(existing)].slice(0, MAX_OPEN_FAILED_URLS);
  const block = formatOpenFailedBlock(deduped, uiLang);
  const body = stripOpenFailedBlock(base);
  return assembleIntelWebCtx([block, body].filter(Boolean), WEB_CTX_HARD_CAP);
}

export function assembleIntelWebCtx(sections, cap) {
  return assembleWebCtxHardCap(sections, cap != null ? cap : WEB_CTX_HARD_CAP);
}

/**
 * 仅在即将结束循环、仍无直读段时写入不足行（实施锁）。
 */
export function applyInsufficientPrefixIfNeeded(webCtx, uiLang, message, endingLoop) {
  if (!endingLoop) return stripWebIntelInsufficientMark(webCtx);
  const flags = parseWebCtxMaterialFlags(webCtx);
  if (flags.hasOfficialDirectSection) return stripWebIntelInsufficientMark(webCtx);
  if (
    !isQuestionNeedsAuthoritativeAnswer(message) &&
    !flags.hasDisclaimer
  ) {
    return stripWebIntelInsufficientMark(webCtx);
  }
  const line = formatWebIntelInsufficientLine(uiLang);
  const body = stripIntelTransientBlocks(webCtx);
  return assembleIntelWebCtx([line, body].filter(Boolean), WEB_CTX_HARD_CAP);
}

export function mergeLoopWebCtxWithDirect(directSection, webCtx, uiLang, cap) {
  const body = stripWebIntelInsufficientBlockOnly(stripWebIntelInsufficientMark(webCtx));
  const sections = [directSection, body].filter(Boolean);
  return assembleIntelWebCtx(sections, cap);
}

function stripWebIntelInsufficientBlockOnly(webCtx) {
  return stripWebIntelInsufficientMark(webCtx);
}