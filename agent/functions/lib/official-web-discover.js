/**
 * Official-site discover helpers (brand aliases, junk entity, user intent).
 */

const OFFICIAL_DOMAIN_BRAND_SUFFIXES = [
  { suffix: "developer.ant-ling.com", tokens: ["ling", "ant-ling", "antling", "百灵", "inclusion"] },
  { suffix: "inclusionai.com", tokens: ["inclusion", "inclusionai", "ling", "百灵", "蚂蚁"] },
  { suffix: "dashscope.aliyun.com", tokens: ["qwen", "dashscope", "通义", "千问", "阿里"] },
  { suffix: "aliyun.com", tokens: ["qwen", "dashscope", "通义", "千问", "阿里", "aliyun"] },
  { suffix: "zhipuai.cn", tokens: ["glm", "zhipu", "智谱"] },
  { suffix: "minimax.io", tokens: ["minimax"] },
  { suffix: "minimaxi.com", tokens: ["minimax"] },
  { suffix: "openrouter.ai", tokens: ["openrouter"] },
];

const VENDOR_INFER_RULES = [
  { entity: "Qwen", re: /qwen|通义|千问|dashscope|阿里云/i },
  { entity: "GLM", re: /glm|智谱|zhipu/i },
  { entity: "MiniMax", re: /minimax/i },
  { entity: "Ling", re: /ling|百灵|inclusionai|inclusion\s*ai|ling\s*studio/i },
  { entity: "OpenRouter", re: /openrouter/i },
];

const VENDOR_TOKEN_IN_TEXT =
  /qwen|通义|千问|dashscope|glm|智谱|zhipu|minimax|ling|百灵|inclusion|openrouter|阿里/i;

const EXPLICIT_OFFICIAL_RE =
  /官网|官方页|官方网站|官方模型|到官网|上官网|去官网|官网查|官方定价|官方价格/i;

const OFFICIAL_TEXT_KW = /官方|官网|official/i;

export function domainBrandTokens(domain) {
  const dom = String(domain || "").trim().toLowerCase();
  if (!dom) return [];
  const out = [];
  for (const row of OFFICIAL_DOMAIN_BRAND_SUFFIXES) {
    const suf = row.suffix;
    if (dom === suf || dom.endsWith("." + suf)) {
      out.push(...row.tokens);
    }
  }
  return out;
}

export function domainMatchesEntityBrand(domain, entity, resultText) {
  const aliases = domainBrandTokens(domain);
  if (!aliases.length) return false;
  const ent = String(entity || "").toLowerCase();
  const text = String(resultText || "").toLowerCase();
  for (const tok of aliases) {
    const t = tok.toLowerCase();
    if (ent.includes(t) || text.includes(t)) return true;
  }
  return false;
}

export function normalizePlannerEntity(entity) {
  let s = String(entity || "")
    .replace(/[\s\u3000]+/g, "")
    .replace(/[的之与和及、，,。．.!！?？:：；;「」【】()（）\[\]]+/g, "")
    .replace(/价格|排序|官网|官方页|官方网站|查价|定价/g, "")
    .trim()
    .toLowerCase();
  return s;
}

export function entityHasVendorToken(text) {
  return VENDOR_TOKEN_IN_TEXT.test(String(text || ""));
}

export function isJunkOfficialEntity(entity, ctx) {
  const raw = String(entity || "").trim();
  if (!raw) return true;
  const norm = normalizePlannerEntity(raw);
  if (!norm || norm === "官网" || norm === "三者" || norm === "three" || norm === "三者官网") {
    return true;
  }
  if (/三者/.test(raw) && !entityHasVendorToken(raw)) return true;
  if (norm === "three" && !entityHasVendorToken(raw)) return true;
  if (ctx && ctx.message) {
    const combo = raw + " " + String(ctx.message).slice(0, 200);
    if (/三者/.test(raw) && entityHasVendorToken(combo)) {
      return false;
    }
  }
  return false;
}

export function isBlockedDiscoverPair(domain, entity) {
  const dom = String(domain || "").trim().toLowerCase();
  const ent = String(entity || "").trim();
  if (!dom || !ent) return false;
  if (!dom.includes("threejs.org")) return false;
  if (isJunkOfficialEntity(ent, null)) return true;
  const norm = normalizePlannerEntity(ent);
  if (norm === "three" || norm === "三者") return true;
  const ascii = ent.toLowerCase().match(/[a-z]+/g) || [];
  if (ascii.length === 1 && ascii[0] === "three" && !entityHasVendorToken(ent)) return true;
  return false;
}

export function userExplicitOfficialIntent(message, history) {
  const parts = [String(message || "")];
  const rows = Array.isArray(history) ? history.slice(-4) : [];
  for (const row of rows) {
    if (row && row.content) parts.push(String(row.content));
  }
  const blob = parts.join("\n");
  return EXPLICIT_OFFICIAL_RE.test(blob);
}

export function inferVendorEntitiesFromContext(message, history) {
  const parts = [String(message || "")];
  const rows = Array.isArray(history) ? history : [];
  for (const row of rows.slice(-4)) {
    if (row && row.content) parts.push(String(row.content));
  }
  return inferVendorEntitiesFromBlob(parts.join("\n"));
}


export function hostnameLabelSegments(domain) {
  const dom = String(domain || "").trim().toLowerCase();
  if (!dom) return [];
  return dom.split(/[.\-]+/).filter(Boolean);
}

export function domainAsciiTokenMatch(domain, token) {
  const tok = String(token || "").trim().toLowerCase();
  if (!tok || tok.length < 2) return false;
  return hostnameLabelSegments(domain).some((seg) => seg === tok);
}

const ENTITY_DISCOVER_BRAND_QUERIES = {
  Ling: ["Ant Ling developer", "inclusionAI", "Ling Studio"],
  Qwen: ["Qwen DashScope", "通义千问 Qwen"],
  GLM: ["智谱 GLM", "Zhipu GLM"],
  MiniMax: ["MiniMax"],
  OpenRouter: ["OpenRouter"],
};

export function officialDiscoverQueriesForEntity(entity) {
  const raw = String(entity || "").trim();
  if (!raw) return [];
  for (const rule of VENDOR_INFER_RULES) {
    if (rule.re.test(raw)) {
      const list = ENTITY_DISCOVER_BRAND_QUERIES[rule.entity];
      if (list && list.length) return list.slice();
    }
  }
  return [];
}

const MULTI_VENDOR_MESSAGE_RE =
  /三者|多家|多厂商|多个厂商|对比|排序|分别|各家|以及.*和/i;

export function messageImpliesMultiVendor(message) {
  return MULTI_VENDOR_MESSAGE_RE.test(String(message || ""));
}

function inferVendorEntitiesFromBlob(blob) {
  const seen = new Set();
  const out = [];
  for (const rule of VENDOR_INFER_RULES) {
    if (rule.re.test(blob) && !seen.has(rule.entity)) {
      seen.add(rule.entity);
      out.push(rule.entity);
    }
  }
  return out.slice(0, 4);
}

export function inferVendorEntitiesFromMessage(message) {
  return inferVendorEntitiesFromBlob(String(message || ""));
}

export function resolveVendorsForCoerce(message, history) {
  const current = inferVendorEntitiesFromMessage(message);
  if (current.length >= 2) return current;
  if (current.length === 1 && !messageImpliesMultiVendor(message)) {
    return current;
  }
  return inferVendorEntitiesFromContext(message, history);
}


export function seedDomainMatchesEntity(entity, domain) {
  return domainMatchesEntityBrand(String(domain || ""), entity, "");
}

export function officialBrandSeedDomains(entity) {
  const out = [];
  for (const row of OFFICIAL_DOMAIN_BRAND_SUFFIXES) {
    const suf = row.suffix;
    if (seedDomainMatchesEntity(entity, suf)) {
      out.push(suf);
    }
  }
  return out;
}

export function defaultOfficialQueries(entity) {
  const ent = String(entity || "").trim().slice(0, 80);
  if (!ent) return ["pricing", "API documentation"];
  return [
    ent + " pricing",
    ent + " API rate limits FAQ",
  ].map((q) => q.slice(0, 200));
}

export function collectBrandDiscoverPhrases(message, history, vendors) {
  const phrases = [];
  const vend = Array.isArray(vendors) ? vendors : [];
  for (const v of vend) {
    if (v) phrases.push(String(v));
  }
  const blob = [message, ...(history || []).map((r) => r && r.content).filter(Boolean)].join(" ");
  if (/inclusion|百灵|ling\s*studio/i.test(blob)) phrases.push("Ling Studio inclusionAI");
  if (/通义|千问/i.test(blob)) phrases.push("通义千问 Qwen");
  const uniq = [];
  const seen = new Set();
  for (const p of phrases) {
    const k = p.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      uniq.push(p.slice(0, 80));
    }
  }
  return uniq.slice(0, 2);
}

export { OFFICIAL_TEXT_KW };