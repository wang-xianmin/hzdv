#!/usr/bin/env python3
"""Apply rev9–rev25 (approved rev25) on hzdv-coerce-follow-rev25 worktree."""
import pathlib
import sys

ROOT = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/root/hzdv-coerce-follow-rev25")
LIB = ROOT / "agent/functions/lib"
API = ROOT / "agent/functions/api"
COORD = ROOT / "scripts/coord"


def w(path: pathlib.Path, text: str) -> None:
    path.write_text(text)
    print("[write]", path.relative_to(ROOT))


def patch(path: pathlib.Path, old: str, new: str, name: str) -> None:
    t = path.read_text()
    if old not in t:
        if name in t or new.split("\n")[0] in t:
            print("[skip already]", name, path.name)
            return
        raise SystemExit(f"patch miss {name} in {path}")
    path.write_text(t.replace(old, new, 1))
    print("[patch]", name, path.name)


# --- official-platform-price.js: export fitSectionAroundSkuAnchor ---
pp = (LIB / "official-platform-price.js").read_text()
if "export function fitSectionAroundSkuAnchor" not in pp:
    pp = pp.replace(
        "function fitExcerptAroundSkuSlice(excerpt, skuSlice, cap, skuAnchor) {",
        "export function fitSectionAroundSkuAnchor(section, cap, skuAnchor) {\n"
        "  const full = String(section || \"\");\n"
        "  const limit = Math.max(1, Number(cap) || 3000);\n"
        "  if (!skuAnchor) return full.length <= limit ? full : full.slice(0, limit);\n"
        "  const skuSlice = extractSkuPriceSlice(full, skuAnchor);\n"
        "  if (!skuSlice) return full.slice(0, limit);\n"
        "  return fitExcerptAroundSkuSlice(full, skuSlice, limit, skuAnchor);\n"
        "}\n\n"
        "function fitExcerptAroundSkuSlice(excerpt, skuSlice, cap, skuAnchor) {",
    )
    (LIB / "official-platform-price.js").write_text(pp)
    print("[patch] fitSectionAroundSkuAnchor official-platform-price.js")

# --- official-web-ctx.js: join + price compare assembly ---
ctx = (LIB / "official-web-ctx.js").read_text()
if "WEB_CTX_SECTION_JOIN" not in ctx:
    insert_after = "export const WEB_CTX_HARD_CAP = 3500;\n"
    block = r'''

export const WEB_CTX_SECTION_JOIN = "\n\n";

export function joinWebCtxSections(parts) {
  const sections = (parts || []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!sections.length) return "";
  return sections.join(WEB_CTX_SECTION_JOIN);
}

export function parseEntityTaggedDirectParts(flat) {
  const s = String(flat || "").trim();
  if (!s) return [];
  const re = /【([^】]+)】/g;
  const hits = [];
  let m;
  while ((m = re.exec(s))) {
    hits.push({ entity: m[1], index: m.index, len: m[0].length });
  }
  if (!hits.length) return [{ entity: "", section: s }];
  const out = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const end = i + 1 < hits.length ? hits[i + 1].index : s.length;
    const chunk = s.slice(h.index, end).trim();
    if (chunk) out.push({ entity: h.entity, section: chunk });
  }
  return out;
}

export function fitPriceCompareDirectJoin(
  directParts,
  skuAnchorsByEntity,
  materialBudget,
  fitSectionAroundSkuAnchor
) {
  const capFn = fitSectionAroundSkuAnchor;
  if (typeof capFn !== "function") {
    throw new Error("fitSectionAroundSkuAnchor required");
  }
  let parts = (directParts || [])
    .map((p) => ({
      entity: String((p && p.entity) || ""),
      section: String((p && p.section) || "").trim(),
    }))
    .filter((p) => p.section);
  if (!parts.length) return "";
  const perEntityCap = OFFICIAL_DIRECT_MAX_WITH_SEARCH;
  parts = parts.map((p) => {
    const anchor = skuAnchorsByEntity && skuAnchorsByEntity[p.entity];
    let sec = p.section;
    if (anchor && sec.length > perEntityCap) {
      sec = capFn(sec, perEntityCap, anchor);
    }
    return { entity: p.entity, section: sec };
  });
  const joinParts = () => joinWebCtxSections(parts.map((p) => p.section));
  let joined = joinParts();
  const sepLen = Math.max(0, parts.length - 1) * WEB_CTX_SECTION_JOIN.length;
  const budget = Math.max(0, Number(materialBudget) || 0);
  if (joined.length <= budget) return joined;
  const totalBody = parts.reduce((n, p) => n + p.section.length, 0) || 1;
  const contentBudget = Math.max(1, budget - sepLen);
  parts = parts.map((p) => {
    const anchor = skuAnchorsByEntity && skuAnchorsByEntity[p.entity];
    const target = Math.max(
      40,
      Math.floor((contentBudget * p.section.length) / totalBody)
    );
    if (!anchor) return { entity: p.entity, section: p.section.slice(0, target) };
    return { entity: p.entity, section: capFn(p.section, target, anchor) };
  });
  joined = joinParts();
  while (joined.length > budget && parts.length) {
    const i = parts.length - 1;
    const anchor = skuAnchorsByEntity && skuAnchorsByEntity[parts[i].entity];
    const shrink = Math.max(20, Math.floor(parts[i].section.length * 0.15));
    const nextLen = Math.max(40, parts[i].section.length - shrink);
    parts[i] = {
      entity: parts[i].entity,
      section: anchor
        ? capFn(parts[i].section, nextLen, anchor)
        : parts[i].section.slice(0, nextLen),
    };
    joined = joinParts();
    if (parts[i].section.length <= 40) parts.pop();
  }
  return joined;
}

/** rev25 locked steps 1–6 */
export function assemblePriceCompareWebCtxFromParts({
  reservedPrefix = "",
  directParts = [],
  searchSection = "",
  skuAnchorsByEntity = {},
  cap = WEB_CTX_HARD_CAP,
  fitSectionAroundSkuAnchor: fitFn,
}) {
  const limit = cap != null ? cap : WEB_CTX_HARD_CAP;
  const prefix = String(reservedPrefix || "").trim();
  const prefixLen = prefix.length;
  const willHaveDirect = (directParts || []).some((p) => String((p && p.section) || "").trim());
  const prefixDirectJoinOverhead =
    prefixLen > 0 && willHaveDirect ? WEB_CTX_SECTION_JOIN.length : 0;
  const directMaterialBudget = Math.max(
    0,
    limit - prefixLen - prefixDirectJoinOverhead
  );
  const fittedDirectJoin = fitPriceCompareDirectJoin(
    directParts,
    skuAnchorsByEntity,
    directMaterialBudget,
    fitFn
  );
  const prefixPlusDirect = joinWebCtxSections([prefix, fittedDirectJoin]);
  const searchIn = String(searchSection || "").trim();
  const directSearchJoinOverhead = searchIn ? WEB_CTX_SECTION_JOIN.length : 0;
  const searchRemaining = Math.max(
    0,
    limit - prefixPlusDirect.length - directSearchJoinOverhead
  );
  let fittedSearch = "";
  if (searchIn && searchRemaining > 0) {
    fittedSearch = trimSectionToCap(searchIn, searchRemaining);
  }
  const webCtx = joinWebCtxSections([prefix, fittedDirectJoin, fittedSearch]);
  if (webCtx.length > limit) {
    throw new Error("assemblePriceCompareWebCtxFromParts exceeded cap");
  }
  return webCtx;
}

'''
    ctx = ctx.replace(insert_after, insert_after + block)
    print("[patch] price compare assembly block official-web-ctx.js")

old_asm = """export function assembleWebCtxHardCap(sections, cap) {
  const limit = cap != null ? cap : WEB_CTX_HARD_CAP;
  const parts = (sections || []).map((s) => String(s || "").trim()).filter(Boolean);
  if (!parts.length) return "";
  let text = parts.join("\\n\\n");
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return text.slice(0, limit - 1) + "…";
}"""

new_asm = """export function assembleWebCtxHardCap(sections, cap, opts) {
  const limit = cap != null ? cap : WEB_CTX_HARD_CAP;
  if (opts && opts.priceCompareMulti) {
    return assemblePriceCompareWebCtxFromParts({
      reservedPrefix: opts.reservedPrefix || "",
      directParts: opts.directParts || [],
      searchSection: opts.searchSection || "",
      skuAnchorsByEntity: opts.skuAnchorsByEntity || {},
      cap: limit,
      fitSectionAroundSkuAnchor: opts.fitSectionAroundSkuAnchor,
    });
  }
  const text = joinWebCtxSections(sections);
  if (!text) return "";
  if (text.length <= limit) return text;
  if (limit <= 1) return text.slice(0, limit);
  return text.slice(0, limit - 1) + "…";
}"""

if old_asm in ctx:
    ctx = ctx.replace(old_asm, new_asm)
    print("[patch] assembleWebCtxHardCap official-web-ctx.js")

old_clamp = """export function clampWebCtx(text, cap) {
  const limit = cap != null ? cap : WEB_CTX_HARD_CAP;
  const s = String(text || "");
  if (s.length <= limit) return s;
  if (limit <= 1) return s.slice(0, limit);
  return s.slice(0, limit - 1) + "…";
}"""

new_clamp = """export function clampWebCtx(text, cap, opts) {
  const limit = cap != null ? cap : WEB_CTX_HARD_CAP;
  const s = String(text || "");
  if (s.length <= limit) return s;
  if (opts && opts.priceCompareMulti && opts.directParts) {
    return assemblePriceCompareWebCtxFromParts({
      reservedPrefix: opts.reservedPrefix || "",
      directParts: opts.directParts,
      searchSection: opts.searchSection || "",
      skuAnchorsByEntity: opts.skuAnchorsByEntity || {},
      cap: limit,
      fitSectionAroundSkuAnchor: opts.fitSectionAroundSkuAnchor,
    });
  }
  if (limit <= 1) return s.slice(0, limit);
  return s.slice(0, limit - 1) + "…";
}"""

if old_clamp in ctx:
    ctx = ctx.replace(old_clamp, new_clamp)
    print("[patch] clampWebCtx official-web-ctx.js")

(LIB / "official-web-ctx.js").write_text(ctx)

# --- official-web-discover.js rev10 ---
disc = (LIB / "official-web-discover.js").read_text()
old_rv = """export function resolveVendorsForCoerce(message, history) {
  const current = inferVendorEntitiesFromMessage(message);
  if (current.length === 1 && !messageImpliesMultiVendor(message)) {
    return current;
  }
  return inferVendorEntitiesFromContext(message, history);
}"""
new_rv = """export function resolveVendorsForCoerce(message, history) {
  const current = inferVendorEntitiesFromMessage(message);
  if (current.length >= 2) return current;
  if (current.length === 1 && !messageImpliesMultiVendor(message)) {
    return current;
  }
  return inferVendorEntitiesFromContext(message, history);
}"""
patch(LIB / "official-web-discover.js", old_rv, new_rv, "resolveVendorsForCoerce")

# --- official-web-run.js ---
run = (LIB / "official-web-run.js").read_text()
if "fitSectionAroundSkuAnchor" not in run:
    run = run.replace(
        """import {
  entityPriceMaterialReady,
  isPlatformCatalogOrMarketingLanding,
  pickPriceFollowHref,
  isRejectedPlatformMarketingFinalUrl,
} from "./official-platform-price.js";""",
        """import {
  entityPriceMaterialReady,
  fitSectionAroundSkuAnchor,
  isPlatformCatalogOrMarketingLanding,
  pickPriceFollowHref,
  isRejectedPlatformMarketingFinalUrl,
} from "./official-platform-price.js";""",
    )
if "joinWebCtxSections" not in run:
    run = run.replace(
        """  OFFICIAL_DIRECT_MAX_WITH_SEARCH,
} from "./official-web-ctx.js";""",
        """  OFFICIAL_DIRECT_MAX_WITH_SEARCH,
  joinWebCtxSections,
  parseEntityTaggedDirectParts,
  assemblePriceCompareWebCtxFromParts,
} from "./official-web-ctx.js";""",
    )

old_merge = """function mergeRetainedDirectAttempts(attempts, uiLang) {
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
  let rows = capped.map((a) => ({
    a,
    weak: isPublishQualityWeak(a),
    part: trimSectionToCap(formatOfficialDirectSection(a, uiLang), perCap),
  }));
  let section = rows.map((r) => r.part).join("\\n\\n---\\n\\n");
  while (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH && rows.some((r) => r.weak)) {
    const wi = rows.findIndex((r) => r.weak);
    rows.splice(wi, 1);
    section = rows.map((r) => r.part).join("\\n\\n---\\n\\n");
  }
  if (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH) {
    section = trimSectionToCap(section, OFFICIAL_DIRECT_MAX_WITH_SEARCH);
  }
  return { section, urls: rows.map((r) => r.a.url) };
}"""

new_merge = """function mergeRetainedDirectAttempts(attempts, uiLang, opts) {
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
    let part =
      priceCompare && skuAnchor
        ? fitSectionAroundSkuAnchor(full, perCap, skuAnchor)
        : trimSectionToCap(full, perCap);
    return { a, weak: isPublishQualityWeak(a), part };
  });
  let section = rows.map((r) => r.part).join("\\n\\n---\\n\\n");
  while (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH && rows.some((r) => r.weak)) {
    const wi = rows.findIndex((r) => r.weak);
    rows.splice(wi, 1);
    section = rows.map((r) => r.part).join("\\n\\n---\\n\\n");
  }
  if (section.length > OFFICIAL_DIRECT_MAX_WITH_SEARCH) {
    if (priceCompare && skuAnchor) {
      section = fitSectionAroundSkuAnchor(section, OFFICIAL_DIRECT_MAX_WITH_SEARCH, skuAnchor);
    } else {
      section = trimSectionToCap(section, OFFICIAL_DIRECT_MAX_WITH_SEARCH);
    }
  }
  return { section, urls: rows.map((r) => r.a.url) };
}"""

patch(LIB / "official-web-run.js", old_merge, new_merge, "mergeRetainedDirectAttempts")

old_follow_gate = """  if (direct && ctx && ctx.isVendorOfficialPriceCompare && skuAnchor) {
    const followed = await maybeFollowPlatformPriceLink(
      direct,
      ctx,
      plan,
      budget,
      skuAnchor,
      uiLang,
      notes
    );
    if (followed && followed.ok && followed !== direct) {
      directAttempts = [followed];
      direct = followed;
    }
  }"""

new_follow_gate = """  let followSucceeded = false;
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
  }"""

patch(LIB / "official-web-run.js", old_follow_gate, new_follow_gate, "pick_follow")

old_weak = """  if (allAttemptsPublishWeak(directAttempts)) {
    direct = null;
    official.directReadEligible = false;
    official.urls = [];
  } else if (directAttempts.length) {
    const merged = mergeRetainedDirectAttempts(directAttempts, uiLang);"""

new_weak = """  if (allAttemptsPublishWeak(directAttempts) && !followSucceeded) {
    direct = null;
    official.directReadEligible = false;
    official.urls = [];
  } else if (directAttempts.length) {
    const merged = mergeRetainedDirectAttempts(directAttempts, uiLang, {
      priceCompare: !!(ctx && ctx.isVendorOfficialPriceCompare),
      skuAnchor:
        ctx && ctx.isVendorOfficialPriceCompare && skuAnchor ? skuAnchor : null,
    });"""

patch(LIB / "official-web-run.js", old_weak, new_weak, "weak_exempt")

old_bw = """export function buildWebCtxFromParts(officialParts, generalPack, replyLang, uiLang) {
  const generalSection = generalPack && generalPack.ok ? formatWebContext(generalPack, replyLang) : "";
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
}"""

new_bw = """export function buildWebCtxFromParts(officialParts, generalPack, replyLang, uiLang, opts) {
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
    const sections = [pc, generalSection].filter(Boolean);
    return joinWebCtxSections(sections);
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
}"""

patch(LIB / "official-web-run.js", old_bw, new_bw, "buildWebCtxFromParts")

# run.js patches persist via patch_file(); do not rewrite stale `run` buffer

# --- llm-websearch.js ---
ws = (API / "llm-websearch.js").read_text()
if "assemblePriceCompareWebCtxFromParts" not in ws:
    ws = ws.replace(
        """import {
  WEB_CTX_HARD_CAP,
  clampWebCtx,
  buildOfficialWebPack,
  assembleWebCtxHardCap,
} from "../lib/official-web-ctx.js";""",
        """import {
  WEB_CTX_HARD_CAP,
  clampWebCtx,
  buildOfficialWebPack,
  assembleWebCtxHardCap,
  joinWebCtxSections,
  parseEntityTaggedDirectParts,
  assemblePriceCompareWebCtxFromParts,
} from "../lib/official-web-ctx.js";""",
    )
    ws = ws.replace(
        """import {
  isVendorOfficialPriceCompareQuestion,
  mapSkuAnchorByPlanEntity,
  entityPriceMaterialReady,
} from "../lib/official-platform-price.js";""",
        """import {
  isVendorOfficialPriceCompareQuestion,
  mapSkuAnchorByPlanEntity,
  entityPriceMaterialReady,
  fitSectionAroundSkuAnchor,
} from "../lib/official-platform-price.js";""",
    )

old_ins = """export function buildPriceCompareInsufficientWebCtx(
  multi,
  { replyLang, uiLang, missing, skuAnchors }
) {
  const miss = Array.isArray(missing) ? missing : [];
  const anchors = skuAnchors && typeof skuAnchors === "object" ? skuAnchors : {};
  const lines = [formatWebIntelInsufficientLine(uiLang)];
  if (miss.length) {
    const detail = miss
      .map((ent) => ent + ":" + (anchors[ent] || "?"))
      .join(", ");
    lines.push(
      uiLang === "en"
        ? "Missing official unit price for: " + detail
        : "缺侧官网单价：" + detail
    );
  }
  const pm = multi && multi.partialMerged;
  if (pm && (pm.directSection || pm.searchSection)) {
    lines.push(
      buildWebCtxFromParts(
        {
          directSection: pm.directSection || "",
          searchSection: pm.searchSection || "",
        },
        null,
        replyLang,
        uiLang
      )
    );
  }
  return clampWebCtx(lines.filter(Boolean).join("\\n\\n"));
}"""

new_ins = """export function buildPriceCompareInsufficientWebCtx(
  multi,
  { replyLang, uiLang, missing, skuAnchors }
) {
  const miss = Array.isArray(missing) ? missing : [];
  const anchors = skuAnchors && typeof skuAnchors === "object" ? skuAnchors : {};
  const prefixLines = [formatWebIntelInsufficientLine(uiLang)];
  if (miss.length) {
    const detail = miss
      .map((ent) => ent + ":" + (anchors[ent] || "?"))
      .join(", ");
    prefixLines.push(
      uiLang === "en"
        ? "Missing official unit price for: " + detail
        : "缺侧官网单价：" + detail
    );
  }
  const reservedPrefix = joinWebCtxSections(prefixLines);
  const pm = multi && multi.partialMerged;
  const directParts = pm
    ? parseEntityTaggedDirectParts(pm.directSection || "")
    : [];
  return assemblePriceCompareWebCtxFromParts({
    reservedPrefix,
    directParts,
    searchSection: (pm && pm.searchSection) || "",
    skuAnchorsByEntity: anchors,
    cap: WEB_CTX_HARD_CAP,
    fitSectionAroundSkuAnchor,
  });
}"""

patch(API / "llm-websearch.js", old_ins, new_ins, "buildPriceCompareInsufficientWebCtx")

old_ok = """  const webCtx = clampWebCtx(
    buildWebCtxFromParts(
      {
        directSection: mergedDirect.join("\\n\\n"),
        searchSection: mergedSearch.join("\\n\\n"),
      },
      null,
      replyLang,
      uiLang
    )
  );"""

new_ok = """  const directPartsByEntity = mergedDirect.map((tagged) => {
    const m = String(tagged || "").match(/^【([^】]+)】([\\s\\S]*)/);
    if (m) {
      return { entity: m[1], section: ("【" + m[1] + "】" + m[2]).trim() };
    }
    return { entity: "", section: String(tagged || "").trim() };
  });
  const webCtx = clampWebCtx(
    buildWebCtxFromParts(
      {
        directSection: mergedDirect.join("\\n\\n"),
        searchSection: mergedSearch.join("\\n\\n"),
      },
      null,
      replyLang,
      uiLang,
      {
        priceCompare: isPriceCompare,
        skuAnchorsByEntity: skuAnchors,
        directPartsByEntity,
      }
    ),
    WEB_CTX_HARD_CAP,
    {
      priceCompareMulti: isPriceCompare,
      directParts: directPartsByEntity,
      searchSection: mergedSearch.join("\\n\\n"),
      skuAnchorsByEntity: skuAnchors,
      fitSectionAroundSkuAnchor,
    }
  );"""

patch(API / "llm-websearch.js", old_ok, new_ok, "executeOfficialMulti_ok")

old_ready = """        const merged = [
          off && off.partialSections && off.partialSections.directSection,
          off && off.partialSections && off.partialSections.searchSection,
        ]
          .filter(Boolean)
          .join("\\n");
        const ready = !!(
          off &&
          off.ok &&
          anchor &&
          entityPriceMaterialReady(merged, anchor)
        );"""

new_ready = """        const ds = off && off.partialSections && off.partialSections.directSection;
        const ready = !!(
          off &&
          off.ok &&
          anchor &&
          ds &&
          entityPriceMaterialReady(ds, anchor)
        );"""

patch(API / "llm-websearch.js", old_ready, new_ready, "ready_single_source")

# rev12: no T2 on price compare fail
old_t2 = """        return jsonResponse(
          await attachWebIntelLoopMeta(env, body.phone, message, ss, {
            success: true,
            phase: "websearch",
            webCtx,
            webPlan,
            official: officialMeta,
            webPack: {
              query: message,
              source: "official",
              results: [],
            },
            webSearch: {
              query: message,
              count: 0,
              latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
              source: "official",
            },
            notes,
            latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
          })
        );
      }
      notes.push(
        uiLang === "en"
          ? "② Official multi path empty → general Tavily"
          : "② 多厂商官网路径无材料 → 回落 Tavily"
      );"""

new_t2 = """        return jsonResponse({
          success: true,
          phase: "websearch",
          webCtx,
          webPlan,
          official: officialMeta,
          webPack: {
            query: message,
            source: "official",
            results: [],
          },
          webSearch: {
            query: message,
            count: 0,
            latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
            source: "official",
          },
          notes,
          latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
          webIntelLoop: { eligible: false },
        });
      }
      notes.push(
        uiLang === "en"
          ? "② Official multi path empty → general Tavily"
          : "② 多厂商官网路径无材料 → 回落 Tavily"
      );"""

if old_t2 in ws:
    ws = ws.replace(old_t2, new_t2)
    print("[patch] no_t2_compare_fail llm-websearch.js")

(API / "llm-websearch.js").write_text(ws)

# --- tests ---
test_path = COORD / "test_official_multi_price_gate.mjs"
test = test_path.read_text()
if "rev25_join" not in test:
    extra = r'''

import {
  joinWebCtxSections,
  WEB_CTX_SECTION_JOIN,
  assemblePriceCompareWebCtxFromParts,
  assembleWebCtxHardCap,
} from "../../agent/functions/lib/official-web-ctx.js";
import { fitSectionAroundSkuAnchor } from "../../agent/functions/lib/official-platform-price.js";

assert.equal(WEB_CTX_SECTION_JOIN.length, 2);
assert.equal(WEB_CTX_SECTION_JOIN.charCodeAt(0), 10);
assert.equal(WEB_CTX_SECTION_JOIN.charCodeAt(1), 10);

const simple = ["a", "b"];
assert.equal(
  joinWebCtxSections(simple),
  assembleWebCtxHardCap(simple, 3500)
);

const padQ = "a".repeat(3400);
const padL = "b".repeat(3400);
const qwenBlock =
  "【Qwen】\n" + padQ + " qwen3.8-flash $0.15 per million tokens";
const lingBlock =
  "【Ling】\n" + padL + " Ling-3.3-flash $0.28 per million tokens";
const webCtxHard = assemblePriceCompareWebCtxFromParts({
  reservedPrefix: "",
  directParts: [
    { entity: "Qwen", section: qwenBlock },
    { entity: "Ling", section: lingBlock },
  ],
  searchSection: "【官网搜索】\n" + "s".repeat(800),
  skuAnchorsByEntity: {
    Qwen: "qwen3.8-flash",
    Ling: "Ling-3.3-flash",
  },
  cap: 3500,
  fitSectionAroundSkuAnchor,
});
assert.ok(webCtxHard.length <= 3500, "rev16_hardcap_success_search len");
assert.ok(webCtxHard.includes("qwen3.8-flash"), "rev16 qwen anchor");
assert.ok(webCtxHard.includes("Ling-3.3-flash"), "rev16 ling anchor");
assert.ok(
  entityPriceMaterialReady(webCtxHard, "Ling-3.3-flash"),
  "rev19 ling block ready"
);

const prefix = "【材料不足】\n缺侧官网单价：Ling:Ling-3.3-flash";
const webCtxIns = buildPriceCompareInsufficientWebCtx(
  {
    ok: false,
    partialMerged: {
      directSection: qwenBlock + "\n\n" + lingBlock,
      searchSection: "【官网搜索】\n" + "s".repeat(800),
    },
    official: { missing: ["Ling"] },
  },
  {
    replyLang: "zh",
    uiLang: "zh",
    missing: ["Ling"],
    skuAnchors: { Ling: "Ling-3.3-flash", Qwen: "qwen3.8-flash" },
  }
);
assert.ok(webCtxIns.includes(INSUFFICIENT_MARK_ZH), "rev22 insufficient mark");
assert.ok(webCtxIns.length <= 3500, "rev22_hardcap_insufficient_search len");
assert.ok(
  entityPriceMaterialReady(webCtxIns, "Ling-3.3-flash"),
  "rev22 ling ready same case"
);

// rev24: prefixPlusDirect at cap => search trimmed to empty
const fullDirect = assemblePriceCompareWebCtxFromParts({
  reservedPrefix: "",
  directParts: [{ entity: "Qwen", section: "【Qwen】\n" + "x".repeat(3490) }],
  searchSection: "",
  skuAnchorsByEntity: { Qwen: "qwen3.8-flash" },
  cap: 3500,
  fitSectionAroundSkuAnchor,
});
const cappedSearch = assemblePriceCompareWebCtxFromParts({
  reservedPrefix: "",
  directParts: [{ entity: "Qwen", section: "【Qwen】\n" + "x".repeat(3490) }],
  searchSection: "search-bit",
  skuAnchorsByEntity: { Qwen: "qwen3.8-flash" },
  cap: 3500,
  fitSectionAroundSkuAnchor,
});
assert.equal(cappedSearch.length, 3500);
assert.ok(!cappedSearch.includes("search-bit"), "rev24 zero search remaining");

'''
    test = test.replace(
        'console.log("test_official_multi_price_gate.mjs OK");',
        extra + '\nconsole.log("test_official_multi_price_gate.mjs OK");',
    )
    w(test_path, test)

print("apply_coerce_follow_rev25.py done")