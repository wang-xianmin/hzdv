/**
 * POST /api/llm-websearch
 * Tavily + tier2 官网直查（official/general）
 */

import {
  assertAnyLoginAccess,
  opsAuthErrorResponse,
  pickKvBinding,
} from "../lib/host.js";
import { detectTextLang, normalizeUiLang } from "../lib/tier1.js";
import { heuristicNeedsWeb, searchTavily, tavilyConfigured } from "../lib/tavily.js";
import { loadWebsearchRefineRules } from "../lib/websearch-refine-store.js";
import {
  normalizeClientContext,
  clientContextNote,
} from "../lib/client-context.js";
import {
  isTier2WebResearchEnabled,
  runWebResearchPlanner,
  PLANNER_TIMEOUT_MS,
  sanitizePlannerError,
  coerceOfficialPlanAfterPlanner,
} from "../lib/web-research-plan.js";
import { resolveVendorsForCoerce } from "../lib/official-web-discover.js";
import {
  isVendorOfficialPriceCompareQuestion,
  mapSkuAnchorByPlanEntity,
  entityPriceMaterialReady,
  fitSectionAroundSkuAnchor,
} from "../lib/official-platform-price.js";
import {
  WebsearchBudget,
  runOfficialWebPath,
  runGeneralTavily,
  buildWebCtxFromParts,
  officialMultiMissingEntities,
  OfficialMultiEntitiesLeftError,
} from "../lib/official-web-run.js";
import {
  WEB_CTX_HARD_CAP,
  clampWebCtx,
  buildOfficialWebPack,
  assembleWebCtxHardCap,
  joinWebCtxSections,
  parseEntityTaggedDirectParts,
  assemblePriceCompareWebCtxFromParts,
} from "../lib/official-web-ctx.js";
import { clientCountryFromRequest } from "../lib/route-mode.js";
import {
  resolveWebIntelLevel,
  buildWebIntelLevel2SupplementaryQuery,
} from "../lib/web-intel-level.js";
import { formatWebContext } from "../lib/tavily.js";
import {
  issueWebIntelLoop,
  MAX_EXTRA_STEPS,
  MAX_LOOP_WALL_MS,
} from "../lib/web-intel-loop-store.js";
import { formatWebIntelInsufficientLine } from "../lib/intel-webctx-prefix.js";
import {
  bumpSubrequests,
  initSubrequestCounter,
  officialSubrequestsExhausted,
  MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY,
} from "../lib/official-subrequest.js";

export const WEBSEARCH_TOTAL_MS = 28000;

export function normalizeWebResearchHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const rows = raw.slice(-4);
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const role = row.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = String(row.content != null ? row.content : row.text || "")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .trim()
      .slice(0, 300);
    if (!content) continue;
    out.push({ role, content });
  }
  return out;
}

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

function appendTavilyNotes(pack, uiLang, searchDepth, notes) {
  if (!pack || !pack.ok) return;
  if (pack.source === "hn") {
    notes.push(
      uiLang === "en"
        ? "② HN API: " + pack.results.length + " stories (" + pack.latencyMs + "ms)"
        : "② HN 官方 API：" + pack.results.length + " 条（" + pack.latencyMs + "ms）"
    );
  } else if (pack.source === "economist") {
    notes.push(
      uiLang === "en"
        ? "② Economist RSS: " + pack.results.length + " items"
        : "② 经济学人 RSS：" + pack.results.length + " 条"
    );
  } else if (pack.source === "bloomberg") {
    notes.push(
      uiLang === "en"
        ? "② Bloomberg RSS: " + pack.results.length + " items"
        : "② 彭博 RSS：" + pack.results.length + " 条"
    );
  } else {
    notes.push(
      uiLang === "en"
        ? "② Tavily: " + pack.results.length + " sources · " + searchDepth
        : "② Tavily：" + pack.results.length + " 条 · " + searchDepth
    );
  }
}


function extractHostsFromOfficialRun(off, webPack) {
  const hosts = new Set();
  if (off && off.official && off.official.domain) hosts.add(off.official.domain);
  if (off && off.direct && off.direct.url) {
    try {
      hosts.add(new URL(off.direct.url).hostname);
    } catch (e) {}
  }
  const packs = (off && off.officialSearchPacks) || [];
  for (const pk of packs) {
    for (const r of (pk && pk.results) || []) {
      try {
        if (r && r.url) hosts.add(new URL(r.url).hostname);
      } catch (e) {}
    }
  }
  if (webPack && webPack.results) {
    for (const r of webPack.results) {
      try {
        if (r && r.url) hosts.add(new URL(r.url).hostname);
      } catch (e) {}
    }
  }
  return [...hosts].filter(Boolean);
}



export function buildPriceCompareInsufficientWebCtx(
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
}

export async function executeOfficialMulti(env, webPlan, runCtx, replyLang, uiLang) {
  const plans = Array.isArray(webPlan.plans) ? webPlan.plans : [];
  const notes = runCtx.notes;
  const domains = [];
  const allHosts = new Set();
  let anyMaterial = false;
  const mergedDirect = [];
  const mergedSearch = [];
  const vendorsForPrice = resolveVendorsForCoerce(runCtx.message, runCtx.history || []);
  const isPriceCompare = isVendorOfficialPriceCompareQuestion(
    runCtx.message,
    vendorsForPrice
  );
  const skuAnchors = isPriceCompare
    ? mapSkuAnchorByPlanEntity(runCtx.message, plans)
    : {};
  runCtx.isVendorOfficialPriceCompare = isPriceCompare;
  runCtx.priceCompareSkuAnchors = skuAnchors;

  initSubrequestCounter(runCtx);
  const perEntityHasSections = {};

  for (let i = 0; i < plans.length; i++) {
    const sub = plans[i];
    const entitiesLeft = plans.length - i;
    runCtx.entitiesLeft = entitiesLeft;
    runCtx.requireEntitiesLeft = true;
    const pathCtx = runCtx;
    const el = pathCtx.entitiesLeft;
    if (!Number.isFinite(el) || el < 1) {
      throw new OfficialMultiEntitiesLeftError("entitiesLeft invalid");
    }
    let off;
    try {
      off = await runOfficialWebPath(env, sub, pathCtx);
    } catch (eOff) {
      if (eOff instanceof OfficialMultiEntitiesLeftError) throw eOff;
      off = { ok: false, official: { strategy: "official", fallback: true } };
    }
    if (sub && sub.entity) {
      if (isPriceCompare) {
        const anchor = skuAnchors[sub.entity];
        const ds = off && off.partialSections && off.partialSections.directSection;
        const ready = !!(
          off &&
          off.ok &&
          anchor &&
          ds &&
          entityPriceMaterialReady(ds, anchor)
        );
        perEntityHasSections[sub.entity] = ready;
        const dom =
          (off && off.official && off.official.domain) ? off.official.domain : "-";
        notes.push(
          uiLang === "en"
            ? "② Compare material[" +
              sub.entity +
              "] anchor=" +
              (anchor || "-") +
              " ready=" +
              ready +
              " domain=" +
              dom
            : "② 比价材料[" +
              sub.entity +
              "] anchor=" +
              (anchor || "-") +
              " ready=" +
              ready +
              " domain=" +
              dom
        );
      } else {
        perEntityHasSections[sub.entity] = !!(off && off.ok && off.partialSections);
      }
    }
    if (off && off.official && off.official.domain) domains.push(off.official.domain);
    for (const h of extractHostsFromOfficialRun(off, null)) allHosts.add(h);
    if (off && off.ok && off.partialSections) {
      anyMaterial = true;
      const tag = sub.entity ? "【" + sub.entity + "】" : "";
      if (off.partialSections.directSection) {
        mergedDirect.push(tag + off.partialSections.directSection);
      }
      if (off.partialSections.searchSection) {
        mergedSearch.push(tag + off.partialSections.searchSection);
      }
    }
  }

  webPlan.domains = domains;
  webPlan.result_hosts = [...allHosts];

  const currentVendors = resolveVendorsForCoerce(runCtx.message, runCtx.history || []);
  const missing = officialMultiMissingEntities(plans, perEntityHasSections, currentVendors);

  if (!anyMaterial || missing.length > 0) {
    return {
      ok: false,
      official: { strategy: "official_multi", fallback: true, domains, missing },
      partialMerged: {
        directSection: mergedDirect.join("\n\n"),
        searchSection: mergedSearch.join("\n\n"),
      },
    };
  }

  const directPartsByEntity = mergedDirect.map((tagged) => {
    const m = String(tagged || "").match(/^【([^】]+)】([\s\S]*)/);
    if (m) {
      return { entity: m[1], section: ("【" + m[1] + "】" + m[2]).trim() };
    }
    return { entity: "", section: String(tagged || "").trim() };
  });
  const webCtx = clampWebCtx(
    buildWebCtxFromParts(
      {
        directSection: mergedDirect.join("\n\n"),
        searchSection: mergedSearch.join("\n\n"),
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
      searchSection: mergedSearch.join("\n\n"),
      skuAnchorsByEntity: skuAnchors,
      fitSectionAroundSkuAnchor,
    }
  );
  return {
    ok: true,
    webCtx,
    webPlan,
    official: { strategy: "official_multi", domains, fallback: false },
    webPack: { query: runCtx.message, source: "official", results: webPlan.result_hosts.map((h) => ({ title: h, url: "https://" + h + "/" })) },
  };
}




async function coordTestRunGeneralTavily(env, message, ctx) {
  if (officialSubrequestsExhausted(ctx)) {
    return {
      ok: false,
      error: "too many subrequests",
      query: message,
      results: [],
      latencyMs: 0,
    };
  }
  bumpSubrequests(ctx, 1);
  const hook = globalThis.__HZDV_COORD_TEST_RUN_GENERAL_TAVILY;
  if (typeof hook === "function") return hook(env, message, ctx);
  return runGeneralTavily(env, message, ctx);
}

async function coordTestSearchTavily(env, query, opts) {
  const hook = globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
  if (typeof hook === "function") return hook(env, query, opts);
  bumpSubrequests(opts && opts.runCtx, 1);
  return searchTavily(env, query, opts);
}

async function maybeApplyWebIntelLevel2Supplementary(
  env,
  message,
  webPlan,
  runCtx,
  general,
  afterOfficialFallback
) {
  if (!afterOfficialFallback || !general) return general;
  if (general.skipped === "search_failed") return general;
  if (resolveWebIntelLevel(runCtx.systemSettings) !== 2) return general;
  const planForQuery =
    webPlan && typeof webPlan === "object" ? webPlan : { entity: "" };
  const query = buildWebIntelLevel2SupplementaryQuery(message, planForQuery);
  const msg = String(message || "").trim();
  if (!query || String(query).trim() === msg) return general;
  if (!runCtx.budget.canSpend(3000)) return general;

  const supPack = await coordTestSearchTavily(env, query, {
    maxResults: runCtx.maxResults,
    searchDepth: runCtx.searchDepth,
    timeoutMs: Math.min(10000, runCtx.budget.remaining()),
    rules: runCtx.refineRules,
  });
  if (!supPack.ok) {
    runCtx.notes.push(
      runCtx.uiLang === "en"
        ? "② Supplementary Tavily failed"
        : "② 档2 补搜失败"
    );
    return general;
  }
  appendTavilyNotes(supPack, runCtx.uiLang, runCtx.searchDepth, runCtx.notes);
  const baseCtx = general.webCtx || "";
  const supSection = formatWebContext(supPack, runCtx.replyLang);
  const webCtx = assembleWebCtxHardCap(
    [baseCtx, supSection].filter(Boolean),
    WEB_CTX_HARD_CAP
  );
  return Object.assign({}, general, { webCtx });
}



function shouldSuppressT2AfterOfficial(runCtx, payload) {
  if (!runCtx || !runCtx.officialAttempted) return false;
  if (runCtx.officialMaterialInsufficient) return true;
  const skipped = payload && payload.skipped;
  if (skipped === "search_failed" || skipped === "insufficient_subrequests") return true;
  const err = String((payload && payload.webSearch && payload.webSearch.error) || "");
  if (/too many subrequests/i.test(err)) return true;
  if (payload && payload.official && payload.official.fallback) return true;
  return false;
}

async function attachWebIntelLoopMetaGuarded(env, phone, message, systemSettings, payload, runCtx) {
  if (shouldSuppressT2AfterOfficial(runCtx, payload)) {
    return Object.assign({}, payload, { webIntelLoop: { eligible: false } });
  }
  if (payload && payload.webIntelLoop && payload.webIntelLoop.eligible === false) return payload;
  return attachWebIntelLoopMeta(env, phone, message, systemSettings, payload);
}

async function attachWebIntelLoopMeta(env, phone, message, systemSettings, payload) {
  if (!payload || payload.success !== true) return payload;
  if (resolveWebIntelLevel(systemSettings) !== 2) return payload;
  const kv = pickKvBinding(env);
  if (!kv) return payload;
  const webCtx = typeof payload.webCtx === "string" ? payload.webCtx : "";
  try {
    const rec = await issueWebIntelLoop(kv, {
      phone,
      message,
      webCtx,
    });
    return Object.assign({}, payload, {
      webIntelLoop: {
        eligible: true,
        loopId: rec.loopId,
        stepCount: 0,
        maxExtraSteps: MAX_EXTRA_STEPS,
        maxLoopWallMs: MAX_LOOP_WALL_MS,
      },
    });
  } catch (e) {
    return payload;
  }
}


function insufficientAfterOfficialNoTavily(runCtx, uiLang, partialWebCtx) {
  const line = formatWebIntelInsufficientLine(uiLang);
  const webCtx = partialWebCtx ? line + "\n\n" + partialWebCtx : line;
  runCtx.notes.push(
    uiLang === "en"
      ? "② Official subrequests exhausted (" +
        MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY +
        "), skip Tavily"
      : "② 官网 subrequest 已达上限（" +
        MAX_OFFICIAL_SUBREQUESTS_BEFORE_TAVILY +
        "），不再回落 Tavily"
  );
  return {
    success: true,
    skipped: "insufficient_subrequests",
    webCtx: clampWebCtx(webCtx),
    webSearch: { query: runCtx.message, count: 0, latencyMs: 0, source: "official" },
    webPack: null,
    latencyMs: 0,
    webIntelLoop: { eligible: false },
  };
}

async function guardedExecuteGeneralOnly(env, message, runCtx, partialWebCtx) {
  if (officialSubrequestsExhausted(runCtx)) {
    return insufficientAfterOfficialNoTavily(runCtx, runCtx.uiLang, partialWebCtx);
  }
  return executeGeneralOnly(env, message, runCtx);
}

async function executeGeneralOnly(env, message, ctx) {
  const pack = await coordTestRunGeneralTavily(env, message, ctx);
  if (!pack.ok) {
    ctx.notes.push(
      ctx.uiLang === "en"
        ? "② Tavily failed: " + (pack.error || "error")
        : "② Tavily 失败：" + (pack.error || "错误")
    );
    const errStr = String(pack.error || "error");
    const tooMany = /too many subrequests/i.test(errStr);
    return {
      success: true,
      skipped: tooMany ? "insufficient_subrequests" : "search_failed",
      webCtx: "",
      webSearch: { query: pack.query, count: 0, latencyMs: pack.latencyMs, error: pack.error },
      webPlan: null,
      official: null,
      latencyMs: pack.latencyMs,
    };
  }
  appendTavilyNotes(pack, ctx.uiLang, ctx.searchDepth, ctx.notes);
  const webCtx = clampWebCtx(
    buildWebCtxFromParts(null, pack, ctx.replyLang, ctx.uiLang)
  );
  return {
    success: true,
    webCtx,
    webSearch: {
      query: pack.query,
      count: pack.results.length,
      latencyMs: pack.latencyMs,
      source: pack.source || "tavily",
    },
    webPack: {
      query: pack.query,
      source: pack.source || "tavily",
      results: (pack.results || []).map((r) => ({
        title: String((r && r.title) || "").slice(0, 300),
        url: String((r && r.url) || "").slice(0, 500),
      })),
    },
    latencyMs: pack.latencyMs,
  };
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
    if (globalThis.__HZDV_COORD_TEST_SKIP_AUTH) {
      body.phone = String(body.phone || "13800000000");
    } else {
      body.phone = (await assertAnyLoginAccess(env, body.phone || "", request)).phone;
    }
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
  const researchHistory = normalizeWebResearchHistory(body.history);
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

  const ss = body.systemSettings || body.system_settings || {};
  if (resolveWebIntelLevel(ss) === 0) {
    notes.push(
      uiLang === "en"
        ? "② Web search disabled (webIntelLevel=0)"
        : "② 联网已关闭（webIntelLevel=0）"
    );
    return jsonResponse({
      success: true,
      phase: "websearch",
      skipped: "web_off",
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

  const maxResults = clampInt(ss.tavilyMaxResults, 1, 10, 5);
  const depthFlag = ss.tavilySearchDepth;
  const searchDepth =
    depthFlag === 1 || depthFlag === "1" || depthFlag === true ? "advanced" : "basic";

  const budget = new WebsearchBudget(WEBSEARCH_TOTAL_MS);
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

  const runCtx = {
    subrequestCount: 0,
    officialAttempted: false,
    officialMaterialInsufficient: false,
    uiLang,
    replyLang,
    notes,
    budget,
    maxResults: Math.min(maxResults, 5),
    searchDepth,
    refineRules,
    clientContextLine: ccNote || "",
    systemSettings: ss,
    country: clientCountryFromRequest(request),
    message,
  };

  try {
    let webPlan = null;
    let officialMeta = null;
    let plan = { strategy: "general" };

    if (isTier2WebResearchEnabled(env) && budget.canSpend(PLANNER_TIMEOUT_MS + 1000)) {
      bumpSubrequests(runCtx, 1);
      const planned = await runWebResearchPlanner(env, {
        message,
        uiLang,
        systemSettings: ss,
        country: runCtx.country,
        clientContextLine: ccNote || "",
        history: researchHistory,
      });
      if (planned.ok && planned.plan) {
        plan = planned.plan;
        webPlan = planned.plan;
        if (planned.plan.reason) {
          notes.push(
            (uiLang === "en" ? "② Web plan: " : "② 联网规划：") + planned.plan.reason
          );
        }
        notes.push(
          uiLang === "en"
            ? "② Web plan strategy=" + plan.strategy + (planned.model ? " · " + planned.model : "")
            : "② 联网规划 → " +
              (plan.strategy === "official" ? "官网直查" : "全站检索") +
              (planned.model ? " · " + planned.model : "")
        );
      } else {
        const perr = sanitizePlannerError(planned.error || "unknown");
        notes.push(
          uiLang === "en"
            ? "② Web planner failed (" + perr + ") → general Tavily"
            : "② 联网规划失败（" + perr + "）→ 回落 Tavily 全站"
        );
      }
    }

    const coerceOut = coerceOfficialPlanAfterPlanner(plan, {
      message,
      history: researchHistory,
      uiLang,
    });
  if (coerceOut && coerceOut.note) notes.push(coerceOut.note);
  if (coerceOut && coerceOut.webPlan) {
    webPlan = coerceOut.webPlan;
    if (coerceOut.webPlan.strategy === "official") {
      plan = coerceOut.webPlan;
    }
  }

  runCtx.history = researchHistory;

    const routeStrategy = webPlan && webPlan.strategy ? webPlan.strategy : plan.strategy;
    let officialHandled = false;

    if (routeStrategy === "official_multi" && webPlan && budget.canSpend(5000)) {
      runCtx.officialAttempted = true;
      let multi;
      try {
        multi = await executeOfficialMulti(env, webPlan, runCtx, replyLang, uiLang);
      } catch (eMulti) {
        if (eMulti instanceof OfficialMultiEntitiesLeftError) throw eMulti;
        const planEnts = (webPlan.plans || [])
          .map((p) => p && p.entity)
          .filter(Boolean);
        multi = {
          ok: false,
          official: {
            strategy: "official_multi",
            fallback: true,
            missing: planEnts.length
              ? planEnts
              : resolveVendorsForCoerce(message, researchHistory),
          },
        };
      }
      if (multi && !multi.ok) runCtx.officialMaterialInsufficient = true;
      if (multi && multi.ok) {
        officialMeta = multi.official;
        notes.push(
          uiLang === "en"
            ? "Step 2/3 web search done → next: generate"
            : "② 搜网完成 → 下一步：生成回答"
        );
        return jsonResponse(
          await attachWebIntelLoopMetaGuarded(env, body.phone, message, ss, {
          success: true,
          phase: "websearch",
          webCtx: multi.webCtx,
          webPlan,
          official: officialMeta,
          webPack: multi.webPack,
          webSearch: {
            query: message,
            count: (multi.webPack && multi.webPack.results && multi.webPack.results.length) || 0,
            latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
            source: "official",
          },
          notes,
          latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
        }, runCtx)
        );
      }
      const vendorsPc = resolveVendorsForCoerce(message, researchHistory);
      const isPriceCompareFail = isVendorOfficialPriceCompareQuestion(
        message,
        vendorsPc
      );
      if (isPriceCompareFail) {
        const missing =
          (multi.official && multi.official.missing) ||
          officialMultiMissingEntities(
            webPlan.plans || [],
            {},
            vendorsPc
          );
        const skuAnchors =
          runCtx.priceCompareSkuAnchors ||
          mapSkuAnchorByPlanEntity(message, webPlan.plans || []);
        notes.push(
          uiLang === "en"
            ? "② Compare official material incomplete: missing " +
              missing.join(", ")
            : "② 比价官网材料未完成：缺侧 " + missing.join("、")
        );
        officialMeta = (multi && multi.official) || {
          strategy: "official_multi",
          fallback: true,
          missing,
        };
        officialMeta.fallback = true;
        const webCtx = buildPriceCompareInsufficientWebCtx(multi, {
          replyLang,
          uiLang,
          missing,
          skuAnchors,
        });
        notes.push(
          uiLang === "en"
            ? "Step 2/3 web search done → next: generate"
            : "② 搜网完成 → 下一步：生成回答"
        );
        return jsonResponse({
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
      if (officialSubrequestsExhausted(runCtx)) {
        notes.push(
          uiLang === "en"
            ? "② Official multi empty, subrequests exhausted"
            : "② 多厂商官网无材料且 subrequest 已满"
        );
        return jsonResponse(
          insufficientAfterOfficialNoTavily(runCtx, uiLang, "")
        );
      }
      notes.push(
        uiLang === "en"
          ? "② Official multi path empty → general Tavily"
          : "② 多厂商官网路径无材料 → 回落 Tavily"
      );
      officialHandled = true;
    }

    if (routeStrategy === "official" && budget.canSpend(5000)) {
      runCtx.officialAttempted = true;
      let off;
      try {
        off = await runOfficialWebPath(env, plan, runCtx);
      } catch (eOff) {
        off = { ok: false, official: { strategy: "official", fallback: true } };
      }
      officialMeta = off.official;
      if (webPlan && off && off.official && off.official.domain) {
        webPlan.domains = [off.official.domain];
        webPlan.result_hosts = extractHostsFromOfficialRun(off, null);
      }
      if (!off.ok) runCtx.officialMaterialInsufficient = true;
      if (off.ok && off.partialSections) {
        const webCtx = clampWebCtx(
          buildWebCtxFromParts(
            {
              directSection: off.partialSections.directSection,
              searchSection: off.partialSections.searchSection,
            },
            null,
            replyLang,
            uiLang
          )
        );
        const webPack = buildOfficialWebPack(off.direct, off.officialSearchPacks);
        notes.push(
          uiLang === "en"
            ? "Step 2/3 web search done → next: generate"
            : "② 搜网完成 → 下一步：生成回答"
        );
        return jsonResponse(
          await attachWebIntelLoopMetaGuarded(env, body.phone, message, ss, {
          success: true,
          phase: "websearch",
          webCtx,
          webPlan,
          official: officialMeta,
          webPack,
          webSearch: {
            query: message,
            count: webPack.results.length,
            latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
            source: "official",
          },
          notes,
          latencyMs: WEBSEARCH_TOTAL_MS - budget.remaining(),
        }, runCtx)
        );
      }
      if (officialSubrequestsExhausted(runCtx)) {
        return jsonResponse(
          insufficientAfterOfficialNoTavily(runCtx, uiLang, "")
        );
      }
      notes.push(
        uiLang === "en" ? "② Official path empty → general Tavily" : "② 官网路径无材料 → 回落 Tavily"
      );
      if (officialMeta) officialMeta.fallback = true;
      officialHandled = true;
      runCtx.officialMaterialInsufficient = true;
    }

    const general = await guardedExecuteGeneralOnly(env, message, runCtx, "");
    notes.push(
      uiLang === "en"
        ? "Step 2/3 web search done → next: generate"
        : "② 搜网完成 → 下一步：生成回答"
    );
    const webCtx = clampWebCtx(general.webCtx || "");
    return jsonResponse(
      await attachWebIntelLoopMetaGuarded(env, body.phone, message, ss, {
      success: true,
      phase: "websearch",
      skipped: general.skipped,
      webCtx,
      webPlan,
      official: officialMeta,
      webPack: general.webPack,
      webSearch: general.webSearch,
      notes,
      latencyMs: general.latencyMs,
    }, runCtx)
    );
  } catch (e) {
    if (e instanceof OfficialMultiEntitiesLeftError) throw e;
    console.error("llm-websearch:", e);
    notes.push(
      uiLang === "en"
        ? "② Websearch error → fallback general Tavily"
        : "② 联网异常 → 尝试回落 Tavily"
    );
    try {
      if (budget.canSpend(3000)) {
        const general = await guardedExecuteGeneralOnly(env, message, runCtx, "");
        notes.push(
          uiLang === "en"
            ? "Step 2/3 web search done → next: generate"
            : "② 搜网完成 → 下一步：生成回答"
        );
        return jsonResponse(
          await attachWebIntelLoopMetaGuarded(env, body.phone, message, ss, {
          success: true,
          phase: "websearch",
          skipped: general.skipped || "recovered",
          webCtx: clampWebCtx(general.webCtx || ""),
          webPack: general.webPack,
          webSearch: general.webSearch,
          notes,
          latencyMs: general.latencyMs,
          error: String((e && e.message) || e),
        }, runCtx)
        );
      }
    } catch (e2) {}
    return jsonResponse({
      success: true,
      phase: "websearch",
      skipped: "error",
      webCtx: "",
      webSearch: null,
      notes,
      error: String((e && e.message) || e),
    });
  }
}

export { executeGeneralOnly, maybeApplyWebIntelLevel2Supplementary, shouldSuppressT2AfterOfficial };
