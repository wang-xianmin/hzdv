/** Brand-seed discover: root probe before domain lock (no vendor URL constants). */

export const BRAND_SEED_MIN_ROOT_VISIBLE = 50;

const MODEL_SIGNAL_RE =
  /model|models|型号|版本|flash|deprecated|下架|deprecat/i;

export function rootShowsModelSignals(text, entity) {
  const blob = String(text || "");
  if (MODEL_SIGNAL_RE.test(blob)) return true;
  const ent = String(entity || "").trim();
  if (ent.length >= 2) {
    const esc = ent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(esc, "i").test(blob) && /model|models|型号/i.test(blob)) {
      return true;
    }
  }
  return false;
}

export function brandSeedRootRejectsDomainLock(probe, entity) {
  if (!probe || !probe.ok) {
    return { reject: true, reason: (probe && probe.error) || "fetch_fail" };
  }
  if (probe.error === "js_shell") {
    return { reject: true, reason: "js_shell" };
  }
  const vis =
    probe.visibleLen != null
      ? probe.visibleLen
      : probe.visibleMainArticlePlain != null
        ? probe.visibleMainArticlePlain
        : 0;
  const text = String(probe.text || "");
  if (vis < BRAND_SEED_MIN_ROOT_VISIBLE && text.length < BRAND_SEED_MIN_ROOT_VISIBLE) {
    return { reject: true, reason: "body_too_short" };
  }
  const tier = probe.materialTier || "";
  if (
    (tier === "index" || tier === "snippet") &&
    !rootShowsModelSignals(text, entity)
  ) {
    return { reject: true, reason: "no_model_signal" };
  }
  return { reject: false, reason: "" };
}
