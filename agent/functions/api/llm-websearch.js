/**
 * POST /api/llm-websearch
 * 仅 Tavily 搜网（短请求），供 Auto 在意图之后、生成之前单独调用。
 *
 * Body: { phone, message, lang?, intent?, systemSettings?, forceWeb? }
 * Returns: { success, webCtx, webSearch, notes, skipped? }
 */

import {
  assertAnyLoginAccess,
  opsAuthErrorResponse,
  pickKvBinding,
} from "../lib/host.js";
import { detectTextLang, normalizeUiLang } from "../lib/tier1.js";
import {
  formatWebContext,
  heuristicNeedsWeb,
  searchTavily,
  tavilyConfigured,
} from "../lib/tavily.js";
import { loadWebsearchRefineRules } from "../lib/websearch-refine-store.js";
import {
  normalizeClientContext,
  clientContextNote,
} from "../lib/client-context.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function clampInt(v, min, max, fallback) {
  const n = parseInt(v, 10);
  if (Number.isNaN(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
  }

  try {
    body.phone = (await assertAnyLoginAccess(env, body.phone || "", request)).phone;
  } catch (err) {
    return opsAuthErrorResponse(err);
  }

  const message = String(body.message || body.prompt || "").trim();
  if (!message) {
    return jsonResponse({ success: false, error: "缺少 message" }, 400);
  }

  const uiLang = normalizeUiLang(body.lang || body.locale || "zh");
  const replyLang = detectTextLang(message, uiLang);
  const forceWeb = body.webSearch === true || body.forceWeb === true;
  const intentWeb =
    !!(body.intent && body.intent.web) && !(body.intent && body.intent.catalog);
  const want = forceWeb || intentWeb || heuristicNeedsWeb(message);
  const notes = [];
  const clientContext = normalizeClientContext(body);
  const ccNote = clientContextNote(clientContext, uiLang);
  if (ccNote) notes.push(ccNote);

  if (!want) {
    notes.push(
      uiLang === "en" ? "② Web search skipped (not needed)" : "② 联网检索跳过（不需要）"
    );
    return jsonResponse({
      success: true,
      phase: "websearch",
      skipped: "not_needed",
      webCtx: "",
      webSearch: null,
      notes,
    });
  }

  if (!tavilyConfigured(env)) {
    notes.push(
      uiLang === "en"
        ? "② Web search needed but TAVILY_API_KEY is not set"
        : "② 需要联网，但未配置 TAVILY_API_KEY"
    );
    return jsonResponse({
      success: true,
      phase: "websearch",
      skipped: "no_key",
      webCtx: "",
      webSearch: null,
      notes,
    });
  }

  const ss = body.systemSettings || body.system_settings || {};
  const maxResults = clampInt(ss.tavilyMaxResults, 1, 10, 5);
  const depthFlag = ss.tavilySearchDepth;
  const searchDepth =
    depthFlag === 1 || depthFlag === "1" || depthFlag === true
      ? "advanced"
      : "basic";

  try {
    let refineRules = null;
    try {
      const kv = pickKvBinding(env);
      if (kv) {
        const loaded = await loadWebsearchRefineRules(kv);
        refineRules = loaded.rules || null;
      }
    } catch (eRules) {
      refineRules = null;
    }

    const pack = await searchTavily(env, message, {
      maxResults: Math.min(maxResults, 5),
      searchDepth,
      timeoutMs: 10000,
      rules: refineRules,
    });
    if (!pack.ok) {
      notes.push(
        uiLang === "en"
          ? "② Tavily failed: " + (pack.error || "error") + " (" + pack.latencyMs + "ms)"
          : "② Tavily 失败：" + (pack.error || "错误") + "（" + pack.latencyMs + "ms）"
      );
      return jsonResponse({
        success: true,
        phase: "websearch",
        skipped: "search_failed",
        webCtx: "",
        webSearch: {
          query: pack.query,
          count: 0,
          latencyMs: pack.latencyMs,
          error: pack.error || null,
        },
        notes,
      });
    }

    const webCtx = formatWebContext(pack, replyLang);
    if (pack.refine && pack.refine.refined) {
      notes.push(
        uiLang === "en"
          ? "② Query refined → \"" +
            pack.query +
            "\"" +
            (pack.refine.hint ? " (" + pack.refine.hint + ")" : "")
          : "② 检索式改写 → 「" +
            pack.query +
            "」" +
            (pack.refine.hint ? "（" + pack.refine.hint + "）" : "")
      );
    }
    if (pack.source === "hn") {
      notes.push(
        uiLang === "en"
          ? "② HN API: " +
            pack.results.length +
            " stories (" +
            pack.latencyMs +
            "ms)"
          : "② HN 官方 API：" +
            pack.results.length +
            " 条（" +
            pack.latencyMs +
            "ms）"
      );
    } else if (pack.source === "economist") {
      notes.push(
        uiLang === "en"
          ? "② Economist RSS: " +
            pack.results.length +
            " items (" +
            pack.latencyMs +
            "ms)"
          : "② 经济学人 RSS：" +
            pack.results.length +
            " 条（" +
            pack.latencyMs +
            "ms）"
      );
    } else if (pack.source === "bloomberg") {
      notes.push(
        uiLang === "en"
          ? "② Bloomberg RSS: " +
            pack.results.length +
            " items (" +
            pack.latencyMs +
            "ms)"
          : "② 彭博 RSS：" +
            pack.results.length +
            " 条（" +
            pack.latencyMs +
            "ms）"
      );
    } else {
      notes.push(
        uiLang === "en"
          ? "② Tavily: " +
            pack.results.length +
            " sources · " +
            searchDepth +
            " (" +
            pack.latencyMs +
            "ms)"
          : "② Tavily：" +
            pack.results.length +
            " 条 · " +
            searchDepth +
            "（" +
            pack.latencyMs +
            "ms）"
      );
    }
    notes.push(
      uiLang === "en"
        ? "Step 2/3 web search done → next: generate"
        : "② 搜网完成 → 下一步：生成回答"
    );

    return jsonResponse({
      success: true,
      phase: "websearch",
      webCtx,
      webPack: {
        query: pack.query,
        source: pack.source || "tavily",
        results: (pack.results || []).map((r) => ({
          title: String((r && r.title) || "").slice(0, 300),
          url: String((r && r.url) || "").slice(0, 500),
        })),
      },
      webSearch: {
        query: pack.query,
        count: pack.results.length,
        latencyMs: pack.latencyMs,
        source: pack.source || "tavily",
      },
      notes,
      latencyMs: pack.latencyMs,
    });
  } catch (e) {
    console.error("llm-websearch:", e);
    return jsonResponse(
      {
        success: false,
        phase: "websearch",
        error: String((e && e.message) || e || "websearch failed"),
        notes,
      },
      500
    );
  }
}
