/**
 * 浏览器客户端上下文（时区/地区/语言），白名单校验后供提示与 notes。
 */

const TZ_RE =
  /^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,3}$/;
const REGION_RE = /^[A-Za-z]{2}(-[A-Za-z]{2})?$/;
const LOCALE_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const MAX_TZ = 64;
const MAX_LOCALE = 32;

function hasControlChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function cleanTimezone(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > MAX_TZ) return "";
  if (s.includes("..") || hasControlChars(s)) return "";
  if (!TZ_RE.test(s)) return "";
  return s;
}

function cleanRegion(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > 8) return "";
  if (!REGION_RE.test(s)) return "";
  return s;
}

function cleanLocale(raw) {
  const s = String(raw || "").trim();
  if (!s || s.length > MAX_LOCALE) return "";
  if (hasControlChars(s)) return "";
  if (!LOCALE_RE.test(s)) return "";
  return s;
}

/** @returns {{ timezone: string, region: string, locale: string, locale_region: string }} */
export function normalizeClientContext(body) {
  const b = body && typeof body === "object" ? body : {};
  return {
    timezone: cleanTimezone(b.timezone),
    region: cleanRegion(b.region),
    locale: cleanLocale(b.locale),
    locale_region: cleanRegion(b.locale_region),
  };
}

/** 一行简短提示（仅已校验字段）；禁止把原始未校验字符串拼进提示。 */
export function clientContextPromptLine(ctx, uiLang) {
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const parts = [];
  const en = uiLang === "en";
  if (c.timezone) {
    parts.push((en ? "Timezone=" : "时区=") + c.timezone);
  }
  if (c.region) {
    parts.push((en ? "Region=" : "地区=") + c.region);
  }
  if (c.locale_region) {
    parts.push(
      (en ? "Browser language region=" : "浏览器语言地区=") + c.locale_region
    );
  }
  if (c.locale) {
    parts.push((en ? "Locale=" : "语言=") + c.locale);
  }
  if (!parts.length) return "";
  return (en ? "[Client] " : "【客户端】") + parts.join("；");
}

export function appendClientContextToSystem(base, ctx, uiLang) {
  const line = clientContextPromptLine(ctx, uiLang);
  if (!line) return base;
  return base + "\n" + line;
}

export function clientContextNote(ctx, uiLang) {
  const line = clientContextPromptLine(ctx, uiLang);
  if (!line) return "";
  return uiLang === "en" ? "Client context: " + line : "客户端上下文：" + line;
}