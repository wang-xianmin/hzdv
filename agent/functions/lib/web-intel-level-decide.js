/**
 * 档2 循环决策 LLM（stop | search | open）。词表补搜不得作为兜底。
 */

import { pickKvBinding } from "./host.js";
import { parsePlannerJson, pickWebPlannerTargets } from "./web-research-plan.js";
import {
  chatCompletions,
  extractAssistantText,
  resolveApiKey,
} from "./openai-compat.js";
import { parseHttpUrl } from "./official-web-guard.js";
import { resolveGenerateProxy } from "./route-mode.js";
import { normalizePendingQuery, normalizePendingUrl } from "./web-intel-loop-store.js";
import {
  enforceIntelDecisionGuard,
  parseWebCtxMaterialFlags,
  parseOpenFailedUrls,
} from "./web-intel-material-hints.js";

export const DECIDE_TIMEOUT_MS = 5000;
const WEB_CTX_PROMPT_MAX = 8000;

function decisionSystemPrompt(uiLang) {
  if (uiLang === "en") {
    return (
      "You decide the next web-research step for an assistant. " +
      "Reply with ONE line of JSON only: " +
      '{"action":"stop"|"search"|"open","query":"...","url":"https://...","reason":"..."}. ' +
      "Use stop only when materials answer the user question. Without [Official direct read], do not stop just because snippets mention old names. " + "If body not read or snippets conflict, prefer search or open. Never open URLs listed under Open failed URLs. " + "Use stop when context is enough. search needs a short query (1-200 chars). " +
      "open needs a full https URL to a public page. For flagship/current/latest official-model questions when an official domain is known, open https://{domain}/ first, then news or deep links to verify. No markdown."
    );
  }
  return (
    "你是联网调研助手，决定下一步动作。" +
    "只输出一行 JSON：{\"action\":\"stop\"|\"search\"|\"open\",\"query\":\"...\",\"url\":\"https://...\",\"reason\":\"...\"}。" +
    "仅当材料能回答问题才可 stop；无【官网直查】时不要因摘要出现旧称呼就 stop；正文未读到或材料冲突时应 search/open；勿打开【调研·打开失败】中列出的 URL。" +"材料足够则 stop。search 时 query 为短检索词（1-200 字）。" +
    "open 时 url 为可公开访问的 https 完整链接。权威/旗舰/当前类问题且材料含官网域时，须先 open 官网根路径 https://{domain}/，再 open 深链核对。不要 Markdown。"
  );
}



function applyDecisionGuard(validated, ctx) {
  const message = String((ctx && ctx.message) || "");
  const webCtx = String((ctx && ctx.webCtx) || "");
  const stepCount = Number(ctx && ctx.stepCount) || 0;
  const maxSteps = Number(ctx && ctx.maxSteps) || 4;
  const guarded = enforceIntelDecisionGuard({
    decision: validated,
    message,
    webCtx,
    stepCount,
    maxSteps,
  });
  if (guarded.action === "search") {
    const query = normalizePendingQuery(guarded.query);
    if (!query) return { ok: false, error: "guard_missing_query" };
    return {
      ok: true,
      action: "search",
      query,
      reason: guarded.reason || "",
      guarded: !!guarded.guarded,
    };
  }
  if (guarded.action === "open") {
    const url = normalizePendingUrl(guarded.url);
    const parsed = parseHttpUrl(url, "");
    if (!parsed) return { ok: false, error: "guard_bad_url" };
    return {
      ok: true,
      action: "open",
      url: parsed.url,
      reason: guarded.reason || "",
      guarded: !!guarded.guarded,
    };
  }
  return {
    ok: true,
    action: "stop",
    reason: guarded.reason || validated.reason || "",
    guarded: !!guarded.guarded,
  };
}

function validateDecisionObject(obj) {
  if (!obj || typeof obj !== "object") return { ok: false, error: "parse" };
  const action = String(obj.action || "").toLowerCase();
  if (action !== "stop" && action !== "search" && action !== "open") {
    return { ok: false, error: "bad_action" };
  }
  const reason = obj.reason != null ? String(obj.reason).slice(0, 300) : "";
  if (action === "stop") {
    return { ok: true, action: "stop", reason };
  }
  if (action === "search") {
    const query = normalizePendingQuery(obj.query);
    if (!query) return { ok: false, error: "missing_query" };
    return { ok: true, action: "search", query, reason };
  }
  const url = normalizePendingUrl(obj.url);
  if (!url || !/^https:\/\//i.test(url)) return { ok: false, error: "bad_url" };
  const parsed = parseHttpUrl(url, "");
  if (!parsed) return { ok: false, error: "bad_url" };
  return { ok: true, action: "open", url: parsed.url, reason };
}

export async function decideWebIntelNextStep(env, ctx) {
  const hook = globalThis.__HZDV_COORD_TEST_LEVEL2_DECISION;
  if (typeof hook === "function") {
    const out = await hook(env, ctx);
    if (out && out.ok === false) return out;
    const validated = validateDecisionObject(out || { action: "stop" });
    if (!validated.ok) {
      return { ok: false, error: validated.error || "hook_invalid" };
    }
    const afterGuard = applyDecisionGuard(validated, ctx);
    if (!afterGuard.ok) return afterGuard;
    return afterGuard;
  }

  const uiLang = (ctx && ctx.uiLang) || "zh";
  const message = String((ctx && ctx.message) || "").trim();
  let webCtx = String((ctx && ctx.webCtx) || "");
  if (webCtx.length > WEB_CTX_PROMPT_MAX) webCtx = webCtx.slice(0, WEB_CTX_PROMPT_MAX);

  const kv = pickKvBinding(env);
  let targets = [];
  try {
    targets = await pickWebPlannerTargets(env, kv);
  } catch (e) {
    targets = [];
  }
  if (!targets.length) {
    return { ok: false, error: "no_model" };
  }

  const systemSettings = (ctx && ctx.systemSettings) || {};
  const country = (ctx && ctx.country) || "";
  const target = targets[0];
  const apiKey = resolveApiKey(env, target.apiKeyEnv);
  if (!apiKey) return { ok: false, error: "no_key" };

  let proxy = null;
  try {
    proxy = resolveGenerateProxy(env, systemSettings, { country, target });
  } catch (e) {
    proxy = null;
  }

  const userContent =
    (uiLang === "en" ? "Question:\n" : "用户问题：\n") +
    message.slice(0, 1200) +
    "\n\n" +
    (uiLang === "en" ? "Current web context:\n" : "当前联网材料：\n") +
    (webCtx || "(empty)") +
    "\n\n" +
    (uiLang === "en" ? "Material flags: " : "材料标记：") +
    JSON.stringify(parseWebCtxMaterialFlags(webCtx)) +
    "\n" +
    (uiLang === "en" ? "Open failed count: " : "打开失败数：") +
    String(parseOpenFailedUrls(webCtx).length);

  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), DECIDE_TIMEOUT_MS) : null;
  try {
    const result = await chatCompletions({
      baseUrl: proxy ? proxy.baseUrl : target.baseUrl,
      apiKey: proxy ? proxy.apiKey : apiKey,
      upstreamBaseUrl: proxy ? target.baseUrl : null,
      upstreamApiKey: proxy ? apiKey : null,
      model: target.modelId,
      messages: [
        { role: "system", content: decisionSystemPrompt(uiLang) },
        { role: "user", content: userContent },
      ],
      temperature: 0.1,
      max_tokens: 320,
      timeoutMs: DECIDE_TIMEOUT_MS,
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!result || !result.ok) {
      return { ok: false, error: (result && result.error) || "upstream" };
    }
    const raw = extractAssistantText(result.data) || "";
    const parsed = parsePlannerJson(raw);
    const validated = validateDecisionObject(parsed);
    if (!validated.ok) return { ok: false, error: validated.error || "parse" };
    const afterGuard = applyDecisionGuard(validated, ctx);
    if (!afterGuard.ok) return afterGuard;
    if (ctx && Array.isArray(ctx.notes) && afterGuard.reason) {
      ctx.notes.push(
        uiLang === "en"
          ? "② Web-intel decide: " + afterGuard.reason
          : "② 调研决策：" + afterGuard.reason
      );
    }
    return afterGuard;
  } catch (e) {
    if (e && e.name === "AbortError") return { ok: false, error: "timeout" };
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}