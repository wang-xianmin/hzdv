import { pickKvBinding } from "./host.js";
import { loadLlmModels } from "./llm-models-store.js";
import {
  chatCompletions,
  extractAssistantText,
  resolveApiKey,
} from "./openai-compat.js";
import {
  isBusinessHours,
  pickModelQueue,
  POLICY_MODEL_IDS,
  readModelRuntimeMap,
} from "./model-policy.js";
import {
  normalizeOfficialDomain,
  parseHttpUrl,
} from "./official-web-guard.js";
import { resolveGenerateProxy } from "./route-mode.js";

export const PLANNER_TIMEOUT_MS = 8000;
const FREE_IDS = new Set(POLICY_MODEL_IDS.free);

export function isOfficialWebPlannerEnabled(env) {
  if (String((env && env.OFFICIAL_WEB_PLANNER) || "").trim() === "0") return false;
  return true;
}

function extractJsonLine(text) {
  const s = String(text || "").trim();
  const line = s.split("\n").find((l) => l.trim().startsWith("{")) || s;
  const start = line.indexOf("{");
  const end = line.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(line.slice(start, end + 1));
  } catch (e) {
    return null;
  }
}

function cleanControl(s, max) {
  return String(s || "")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, max);
}

export function validateWebResearchPlan(raw, officialDomainHint) {
  if (!raw || typeof raw !== "object") return { ok: false, error: "parse" };
  const strategy = String(raw.strategy || "")
    .trim()
    .toLowerCase();
  if (strategy !== "official" && strategy !== "general") return { ok: false, error: "strategy" };
  const entity = cleanControl(raw.entity, 120);
  const official_domain = normalizeOfficialDomain(raw.official_domain || officialDomainHint);
  const reason = cleanControl(raw.reason, 40);
  const queries = (Array.isArray(raw.queries) ? raw.queries : [])
    .map((q) => cleanControl(q, 200))
    .filter(Boolean)
    .slice(0, 3);
  if (strategy === "official" && queries.length < 2 && entity) {
    if (queries.length === 0) queries.push(entity.slice(0, 200));
    if (queries.length === 1) queries.push((entity + " pricing API documentation").slice(0, 200));
  }
  const steps = (Array.isArray(raw.steps) ? raw.steps : [])
    .map((x) => cleanControl(x, 80))
    .filter(Boolean)
    .slice(0, 6);
  const official_urls = [];
  const urlIn = Array.isArray(raw.official_urls) ? raw.official_urls : [];
  for (const u of urlIn) {
    const dom = official_domain || normalizeOfficialDomain(officialDomainHint);
    if (!dom) continue;
    const p = parseHttpUrl(u, dom);
    if (p) official_urls.push(p.url);
    if (official_urls.length >= 3) break;
  }
  if (strategy === "general") {
    return {
      ok: true,
      plan: {
        strategy: "general",
        entity,
        official_domain: "",
        official_urls: [],
        queries: queries.slice(0, 3),
        steps,
        reason,
      },
    };
  }
  return {
    ok: true,
    plan: {
      strategy: "official",
      entity,
      official_domain,
      official_urls,
      queries: queries.slice(0, 3),
      steps,
      reason,
    },
  };
}

function plannerSystemPrompt(uiLang) {
  const extra =
    uiLang === "en"
      ? " Leave official_domain/urls empty if unsure. queries are on-site search terms only — no site: or external domains. Known public JSON/API URLs may go in official_urls. Ignore systemSettings.plannerEnabled."
      : " official_domain/urls 不确定则留空；queries 为官网站内检索词，禁止 site: 或外站域名；已知官方 JSON/API URL 可放 official_urls；不读取 plannerEnabled。";
  if (uiLang === "en") {
    return (
      "You are a web research planner. Output ONE line of JSON only: " +
      '{"strategy":"official"|"general","entity":"","official_domain":"","official_urls":[],"queries":["",""],"steps":[],"reason":""}. ' +
      "Vendor/product/API/pricing/docs → official; news/compare/community/real-time → general. " +
      "Fill official_domain/urls only when confident. queries 2-3 short on-site phrases. reason <=40 chars (notes only)." +
      extra
    );
  }
  return (
    "你是联网研究规划器。只输出一行 JSON：" +
    '{"strategy":"official"|"general","entity":"","official_domain":"","official_urls":[],"queries":["",""],"steps":[],"reason":""}。' +
    "厂商/产品/API/价格/文档 → official；新闻/对比/社区/实时 → general。" +
    "仅确知时填 official_domain/urls；queries 2-3 条站内短语；reason 仅 notes、≤40 字。" +
    extra
  );
}

export async function pickWebPlannerTarget(env, kv) {
  try {
    const { models } = await loadLlmModels(kv, env, { readOnly: true });
    const enabled = (models || []).filter(
      (m) => m && m.enabled !== false && m.modelId && m.baseUrl
    );
    const modelIds = enabled.map((m) => String(m.modelId).trim()).filter(Boolean);
    let runtime = {};
    try {
      runtime = await readModelRuntimeMap(kv, modelIds);
    } catch (e) {
      runtime = {};
    }
    const picked = pickModelQueue({
      models: enabled,
      task: "chat",
      runtime,
      emergencyFallback: false,
      preferVision: false,
    });
    const queue = (picked.queue || []).filter(
      (m) => !FREE_IDS.has(String(m.modelId || "").trim())
    );
    return queue.length ? queue[0] : null;
  } catch (e) {
    return null;
  }
}

export async function runWebResearchPlanner(env, ctx) {
  try {
    const kv = pickKvBinding(env);
    const uiLang = ctx.uiLang || "zh";
    const message = String(ctx.message || "").trim();
    if (!message) return { ok: false, error: "empty", fallback: true };

    const target = await pickWebPlannerTarget(env, kv);
    if (!target) return { ok: false, error: "no_model", fallback: true };

    const apiKey = resolveApiKey(env, target.apiKeyEnv);
    if (!apiKey) return { ok: false, error: "no_key", fallback: true };

    const systemSettings = ctx.systemSettings || {};
    const country = ctx.country || "";
    let proxy = null;
    try {
      proxy = resolveGenerateProxy(env, systemSettings, { country, target });
    } catch (e) {
      proxy = null;
    }

    const ccLine =
      ctx.clientContextLine != null
        ? "\n" + String(ctx.clientContextLine).slice(0, 400)
        : "";

    const user =
      (uiLang === "en" ? "Question:\n" : "用户问题：\n") +
      message.slice(0, 1200) +
      ccLine;

    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), PLANNER_TIMEOUT_MS) : null;

    try {
      const result = await chatCompletions({
        baseUrl: proxy ? proxy.baseUrl : target.baseUrl,
        apiKey: proxy ? proxy.apiKey : apiKey,
        upstreamBaseUrl: proxy ? target.baseUrl : null,
        upstreamApiKey: proxy ? apiKey : null,
        model: target.modelId,
        messages: [
          { role: "system", content: plannerSystemPrompt(uiLang) },
          { role: "user", content: user },
        ],
        temperature: 0.1,
        max_tokens: 280,
        timeoutMs: PLANNER_TIMEOUT_MS,
        signal: ctrl ? ctrl.signal : undefined,
      });
      const raw = extractAssistantText(result.data) || "";
      const parsed = extractJsonLine(raw);
      const validated = validateWebResearchPlan(parsed);
      if (!validated.ok) {
        return { ok: false, error: validated.error, fallback: true, model: target.modelId };
      }
      return {
        ok: true,
        plan: validated.plan,
        model: target.modelId,
        businessHours: isBusinessHours(Date.now()),
      };
    } catch (e) {
      return {
        ok: false,
        error: e && e.name === "AbortError" ? "timeout" : String((e && e.message) || e),
        fallback: true,
        model: target.modelId,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (e) {
    return {
      ok: false,
      error: String((e && e.message) || e),
      fallback: true,
    };
  }
}