/**
 * Auto P2：目录候选上下文与 web 清理（纯函数，可单测）。
 */

const LOW_CONF_CATALOG_PREFIX_ZH =
  "【低置信目录】下列为低置信检索，可能不相关；只引用明确相关项，否则一句说明无匹配，禁止编造。\n";
const LOW_CONF_CATALOG_PREFIX_EN =
  "[Low-confidence catalog] Items may be irrelevant; cite only clearly relevant ones, else one sentence — no match; do not invent.\n";

export function shouldClearWebForPlan(planObj) {
  return !!(planObj && planObj.need === "catalog");
}

export function shouldUseLowConfPrefix(status, candidates) {
  const st = String(status || "").trim();
  if (st !== "hit") return true;
  const list = Array.isArray(candidates) ? candidates : [];
  return list.some((row) => row && row.above_threshold === false);
}

export function formatCatalogCandidatesCtx(candidates, status, replyLang) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return "";
  const en = replyLang === "en";
  let block = "";
  if (shouldUseLowConfPrefix(status, list)) {
    block = en ? LOW_CONF_CATALOG_PREFIX_EN : LOW_CONF_CATALOG_PREFIX_ZH;
  }
  list.forEach((it, i) => {
    const line =
      "[" +
      (it.rank || i + 1) +
      "] score=" +
      (Number(it.score) || 0).toFixed(2) +
      " " +
      (it.name || "") +
      (it.model ? " · " + it.model : "") +
      (it.blurb ? "\n    " + it.blurb : "");
    block += line + "\n";
  });
  return block.slice(0, 2200);
}