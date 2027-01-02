/** Brand-seed discover: root probe before domain lock (no vendor URL constants). */
import { seedDomainMatchesEntity } from "./official-web-discover.js";

function hostFromProbeUrl(url) {
  try {
    return new URL(String(url || "")).hostname.toLowerCase();
  } catch (e) {
    return "";
  }
}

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

export function brandSeedRootRejectsDomainLock(probe, entity, seedDom) {
  if (!probe) {
    return { reject: true, reason: "fetch_fail" };
  }
  // fetchOfficialPage returns js_shell as ok=false (no host field): lock the
  // domain first, matched via the pre-matched seed dom or probe.url host.
  if (probe.error === "js_shell") {
    const seed = String(seedDom || "")
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .split("/")[0];
    const matchHost = seed || hostFromProbeUrl(probe.url);
    if (matchHost && seedDomainMatchesEntity(entity, matchHost)) {
      return { reject: false, reason: "brand_seed_root_js_shell" };
    }
    return { reject: true, reason: "js_shell" };
  }
  if (!probe.ok) {
    return { reject: true, reason: probe.error || "fetch_fail" };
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
