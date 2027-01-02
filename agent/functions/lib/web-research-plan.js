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
import {
  userExplicitOfficialIntent,
  inferVendorEntitiesFromContext,
  inferVendorEntitiesFromMessage,
  resolveVendorsForCoerce,
  isJunkOfficialEntity,
  defaultOfficialQueries,
  normalizePlannerEntity,
} from "./official-web-discover.js";
import { messageOfficialPricingIntent } from "./official-platform-price.js";
import { isQuestionNeedsAuthoritativeAnswer } from "./web-intel-material-hints.js";

export { messageOfficialPricingIntent };

export const PLANNER_TIMEOUT_MS = 12000;
export const PLANNER_RETRY_MIN_MS = 1500;
const FREE_IDS = new Set(POLICY_MODEL_IDS.free);

export function isTier2WebResearchEnabled(env) {
  if (String((env && env.OFFICIAL_WEB_PLANNER) || "").trim() === "0") return false;
  return true;
}

function stripTrailingCommasOutsideStrings(str) {
  const s = String(str);
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (j < s.length && (s[j] === "}" || s[j] === "]")) continue;
    }
    out += c;
  }
  return out;
}

function tryParsePlannerJsonString(str) {
  try {
    return JSON.parse(str);
  } catch (e) {
    const fixed = stripTrailingCommasOutsideStrings(str);
    try {
      return JSON.parse(fixed);
    } catch (e2) {
      return null;
    }
  }
}

export function parsePlannerJson(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const direct = tryParsePlannerJsonString(s);
  if (direct && typeof direct === "object") return direct;
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        const slice = s.slice(start, i + 1);
        const obj = tryParsePlannerJsonString(slice);
        if (obj && typeof obj === "object") return obj;
        return null;
      }
    }
  }
  return null;
}

export function sanitizePlannerError(err) {
  let s = String(err || "unknown")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > 32) s = s.slice(0, 32);
  return s || "unknown";
}

export function isRetryablePlannerError(error) {
  const e = String(error || "");
  if (e === "timeout" || e === "no_model" || e === "no_key" || e === "empty") return false;
  if (e === "parse" || e === "strategy") return true;
  return false;
}


function formatWebResearchHistoryBlock(history, uiLang) {
  const rows = (Array.isArray(history) ? history : []).slice(-4);
  if (!rows.length) return "";
  const lines = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const role = row.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = cleanControl(row.content, 300);
    if (!content) continue;
    if (uiLang === "en") {
      lines.push((role === "user" ? "User: " : "Assistant: ") + content);
    } else {
      lines.push((role === "user" ? "用户：" : "助手：") + content);
    }
  }
  if (!lines.length) return "";
  const head = uiLang === "en" ? "Recent conversation:\n" : "近期对话：\n";
  return head + lines.join("\n") + "\n\n";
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
  const fmt =
    uiLang === "en"
      ? "Output ONE line of pure JSON only — no Markdown fences, no explanation, no line breaks."
      : "只输出一行纯 JSON，不要 Markdown 代码块、不要解释、不要换行。";
  const extra =
    uiLang === "en"
      ? " Prefer official_urls as specific docs/FAQ/product pages, not site home. Avoid putting huge bulk JSON/model-list APIs first—only small/targeted public JSON when clearly needed. For quota/rate-limit/pricing questions, queries must use specific terms such as rate limits, requests per day, credits, FAQ, official docs—not vague words alone. Leave official_domain/urls empty if unsure. queries are on-site search terms only — no site: or external domains. For free model lists or available-model catalogs, prefer official collection/listing pages (e.g. OpenRouter collections/free-models) over FAQ or generic docs home; for a specific model's availability or pricing, prefer that model's official product page; if unsure leave official_urls empty."
      : " official_urls 优先具体文档/FAQ/产品页，勿把全量模型列表等超大 JSON API 放在首位，仅确需且端点较小时再放公开 JSON/API。额度/限流/价格类问题 queries 须含 rate limits、requests per day、credits、FAQ、官方文档等具体词，提高 FAQ/限流段落命中率；official_domain/urls 不确定则留空；queries 为官网站内检索词，禁止 site: 或外站域名。 问免费模型清单/可用型号时 official_urls 优先官方集合/列表/模型页（如 OpenRouter 的 collections/free-models），勿优先 FAQ 或文档首页；问某一具体模型时优先该模型官方页；不确定则留空靠站内 queries 定位。";
  if (uiLang === "en") {
    return (
      "You are a web research planner. " +
      fmt +
      ' Schema: {"strategy":"official"|"general","entity":"","official_domain":"","official_urls":[],"queries":["",""],"steps":[],"reason":""}. ' +
      "Vendor/product/API/pricing/docs → official; news/compare/community/real-time → general. Use recent conversation (when present) to infer vendor/entity; if the current question omits the vendor but recent turns name it, keep that vendor. If you still cannot identify a clear vendor or official domain with confidence, choose strategy general — do not guess an official site. " +
      "Fill official_domain/urls only when confident. queries 2-3 short on-site phrases. reason <=40 chars (notes only)." +
      extra
    );
  }
  return (
    "你是联网研究规划器。" +
    fmt +
    ' 格式：{"strategy":"official"|"general","entity":"","official_domain":"","official_urls":[],"queries":["",""],"steps":[],"reason":""}。' +
    "厂商/产品/API/价格/文档 → official；新闻/对比/社区/实时 → general。 结合近期对话（如有）确定厂商/实体；当前问题省略厂商但近期对话已明确时沿用该厂商。若仍无法确定明确厂商或官方域名且不能确认官网归属，strategy 选 general，不要猜官网。" +
    "仅确知时填 official_domain/urls；queries 2-3 条站内短语；reason 仅 notes、≤40 字。" +
    extra
  );
}

export function prioritizeWebPlannerTargets(queue, env) {
  void env;
  return (Array.isArray(queue) ? queue : []).filter(
    (m) => m && !FREE_IDS.has(String(m.modelId || "").trim())
  );
}

export async function pickWebPlannerTargets(env, kv) {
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
    return prioritizeWebPlannerTargets(picked.queue || [], env);
  } catch (e) {
    return [];
  }
}

export async function pickWebPlannerTarget(env, kv) {
  const targets = await pickWebPlannerTargets(env, kv);
  return targets.length ? targets[0] : null;
}


function mapPlannerChatFailure(result) {
  if (!result) return { ok: false, error: sanitizePlannerError("upstream") };
  if (result.ok !== false) return null;
  if (result.reasoningOnly || result.skippableReason === "reasoning_only") {
    return { ok: false, error: "reasoning_only" };
  }
  if (result.skippableReason) {
    return { ok: false, error: sanitizePlannerError(result.skippableReason) };
  }
  const errMsg = String(result.error || "");
  if (/timeout|超时|aborted|abort/i.test(errMsg)) {
    return { ok: false, error: "timeout" };
  }
  return { ok: false, error: sanitizePlannerError(result.error || "upstream") };
}

async function plannerOneCall({
  target,
  proxy,
  apiKey,
  uiLang,
  userContent,
  remainingMs,
  signal,
  chatFn,
}) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const abortOuter = signal;
  if (abortOuter && ctrl) {
    if (abortOuter.aborted) ctrl.abort();
    else abortOuter.addEventListener("abort", () => ctrl.abort());
  }
  const ms = Math.max(500, remainingMs);
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
  try {
    const result = await chatFn({
      baseUrl: proxy ? proxy.baseUrl : target.baseUrl,
      apiKey: proxy ? proxy.apiKey : apiKey,
      upstreamBaseUrl: proxy ? target.baseUrl : null,
      upstreamApiKey: proxy ? apiKey : null,
      model: target.modelId,
      messages: [
        { role: "system", content: plannerSystemPrompt(uiLang) },
        { role: "user", content: userContent },
      ],
      temperature: 0.1,
      max_tokens: 480,
      timeoutMs: ms,
      signal: ctrl ? ctrl.signal : abortOuter,
    });
    const chatFail = mapPlannerChatFailure(result);
    if (chatFail) return chatFail;
    const raw = extractAssistantText(result.data) || "";
    const parsed = parsePlannerJson(raw);
    if (!parsed) return { ok: false, error: "parse" };
    const validated = validateWebResearchPlan(parsed);
    if (!validated.ok) return { ok: false, error: validated.error };
    return { ok: true, plan: validated.plan };
  } catch (e) {
    if (e && e.name === "AbortError") return { ok: false, error: "timeout" };
    const msg = String((e && e.message) || e || "upstream");
    if (/timeout|timed out|abort/i.test(msg)) return { ok: false, error: "timeout" };
    return { ok: false, error: sanitizePlannerError(msg) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function runWebResearchPlanner(env, ctx, deps) {
  const chatFn = (deps && deps.chatCompletions) || chatCompletions;
  const MAX_PLANNER_TARGETS = 2;
  const PRIMARY_CAP_MS = 8000;
  const NEXT_RESERVE_MS = 3000;
  try {
    const kv = pickKvBinding(env);
    const uiLang = ctx.uiLang || "zh";
    const message = String(ctx.message || "").trim();
    if (!message) return { ok: false, error: "empty", fallback: true };

    let targets = [];
    if (deps && Array.isArray(deps.plannerTargets) && deps.plannerTargets.length) {
      targets = deps.plannerTargets.slice(0, MAX_PLANNER_TARGETS);
    } else if (deps && deps.plannerTarget) {
      targets = [deps.plannerTarget];
    } else {
      targets = (await pickWebPlannerTargets(env, kv)).slice(0, MAX_PLANNER_TARGETS);
    }
    if (!targets.length) return { ok: false, error: "no_model", fallback: true };

    const systemSettings = ctx.systemSettings || {};
    const country = ctx.country || "";
    const sharedApiKey = deps && deps.plannerApiKey;

    const ccLine =
      ctx.clientContextLine != null
        ? "\n" + String(ctx.clientContextLine).slice(0, 400)
        : "";

    const historyBlock = formatWebResearchHistoryBlock(ctx.history, uiLang);
    const userBase =
      historyBlock +
      (uiLang === "en" ? "Question:\n" : "用户问题：\n") +
      message.slice(0, 1200) +
      ccLine;

    const deadline = Date.now() + PLANNER_TIMEOUT_MS;
    const remain = () => Math.max(0, deadline - Date.now());

    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), PLANNER_TIMEOUT_MS) : null;

    let lastError = "upstream";
    let lastModel = "";

    try {
      for (let ti = 0; ti < targets.length && ti < MAX_PLANNER_TARGETS; ti++) {
        const target = targets[ti];
        lastModel = target.modelId || lastModel;
        const hasMore = ti + 1 < targets.length && ti + 1 < MAX_PLANNER_TARGETS;
        const apiKey =
          sharedApiKey || resolveApiKey(env, target.apiKeyEnv);
        if (!apiKey) {
          lastError = "no_key";
          continue;
        }
        let proxy = null;
        try {
          proxy = resolveGenerateProxy(env, systemSettings, { country, target });
        } catch (e) {
          proxy = null;
        }

        const budgetMs = (isRetry) => {
          const rem = remain();
          if (rem < PLANNER_RETRY_MIN_MS) return 0;
          if (hasMore) {
            const cap = isRetry ? 4000 : PRIMARY_CAP_MS;
            return Math.min(cap, Math.max(0, rem - NEXT_RESERVE_MS));
          }
          return rem;
        };

        let ms = budgetMs(false);
        if (ms < PLANNER_RETRY_MIN_MS) {
          lastError = lastError || "timeout";
          if (remain() >= PLANNER_RETRY_MIN_MS && hasMore) continue;
          break;
        }

        let attempt = await plannerOneCall({
          target,
          proxy,
          apiKey,
          uiLang,
          userContent: userBase,
          remainingMs: ms,
          signal: ctrl ? ctrl.signal : undefined,
          chatFn,
        });

        if (
          !attempt.ok &&
          isRetryablePlannerError(attempt.error) &&
          remain() >= PLANNER_RETRY_MIN_MS
        ) {
          const retryHint =
            uiLang === "en"
              ? "\n\nReply with one line of pure JSON only. No markdown or explanation."
              : "\n\n只输出一行纯 JSON，不要 Markdown 或解释。";
          const retryMs = budgetMs(true);
          if (retryMs >= PLANNER_RETRY_MIN_MS) {
            const second = await plannerOneCall({
              target,
              proxy,
              apiKey,
              uiLang,
              userContent: userBase + retryHint,
              remainingMs: retryMs,
              signal: ctrl ? ctrl.signal : undefined,
              chatFn,
            });
            if (second.ok) attempt = second;
            else attempt = second;
          }
        }

        if (attempt.ok) {
          return {
            ok: true,
            plan: attempt.plan,
            model: target.modelId,
            businessHours: isBusinessHours(Date.now()),
          };
        }

        lastError = attempt.error || lastError;
        if (remain() >= PLANNER_RETRY_MIN_MS && hasMore) continue;
        break;
      }

      return {
        ok: false,
        error: sanitizePlannerError(lastError || "upstream"),
        fallback: true,
        model: lastModel,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (e) {
    return {
      ok: false,
      error: sanitizePlannerError((e && e.message) || e),
      fallback: true,
    };
  }
}

export {
  normalizePlannerEntity,
  isJunkOfficialEntity,
  inferVendorEntitiesFromContext,
  inferVendorEntitiesFromMessage,
  resolveVendorsForCoerce,
} from "./official-web-discover.js";

export function coerceOfficialPlanAfterPlanner(plan, ctx) {
  const message = String((ctx && ctx.message) || "");
  const history = (ctx && ctx.history) || [];
  const uiLang = (ctx && ctx.uiLang) || "zh";
  const vendors = resolveVendorsForCoerce(message, history);
  const explicit = userExplicitOfficialIntent(message, history);
  const seed =
    plan && typeof plan === "object"
      ? plan
      : {
          strategy: "general",
          entity: "",
          official_domain: "",
          official_urls: [],
          queries: [],
          steps: [],
          reason: "",
        };
  const junkOrEmpty = isJunkOfficialEntity(seed.entity, { message, history });

  const noteZh =
    "② 服务端：明示官网，覆盖 planner " + String(seed.strategy || "general");
  const noteEn =
    "② Server: explicit official → override planner " + String(seed.strategy || "general");
  const note = uiLang === "en" ? noteEn : noteZh;

  function buildSubPlan(entity) {
    const queries =
      Array.isArray(seed.queries) && seed.queries.filter(Boolean).length >= 2
        ? seed.queries.slice(0, 3)
        : defaultOfficialQueries(entity);
    return {
      strategy: "official",
      entity,
      official_domain: "",
      official_urls: [],
      queries,
      steps: seed.steps || [],
      reason: seed.reason || "",
    };
  }

  function officialMulti(vendorList, reasonTag) {
    const plans = vendorList.slice(0, 4).map((v) => buildSubPlan(v));
    return {
      coerced: true,
      note,
      webPlan: {
        strategy: "official_multi",
        entity: plans.map((x) => x.entity).join(", "),
        official_domain: "",
        official_urls: [],
        queries: [],
        steps: seed.steps || [],
        reason: reasonTag || seed.reason || "",
        plans,
        domains: [],
        result_hosts: [],
      },
    };
  }

  if (vendors.length >= 2) {
    if (junkOrEmpty || seed.strategy === "general" || explicit) {
      return officialMulti(vendors, "multi-vendor");
    }
    if (seed.strategy === "official" && !junkOrEmpty) {
      const ent = String(seed.entity || "").toLowerCase();
      const hit = vendors.filter((v) => ent.includes(String(v).toLowerCase()));
      if (hit.length < vendors.length) return officialMulti(vendors, "infer-multi");
    }
  }

  const pricingIntent = messageOfficialPricingIntent(message);
  const authoritativeIntent = isQuestionNeedsAuthoritativeAnswer(message);
  if (
    vendors.length === 1 &&
    (explicit || junkOrEmpty || pricingIntent || authoritativeIntent) &&
    seed.strategy === "general"
  ) {
    return { coerced: true, note, webPlan: buildSubPlan(vendors[0]) };
  }

  if (seed.strategy === "official" && junkOrEmpty && vendors.length === 1) {
    return { coerced: true, note, webPlan: buildSubPlan(vendors[0]) };
  }

  if (explicit && !vendors.length && seed.strategy === "general") {
    return {
      coerced: false,
      note:
        uiLang === "en"
          ? "② Server: explicit official but no vendor anchor → general"
          : "② 服务端：明示官网但未抽出厂商 → 保持全站",
      webPlan: { ...seed, strategy: "general" },
    };
  }

  return { coerced: false, webPlan: { ...seed } };
}

