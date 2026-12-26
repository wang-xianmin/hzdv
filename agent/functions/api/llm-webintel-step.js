/**
 * POST /api/llm-webintel-step — 档2 分步循环（decide | search | open）
 */

import {
  assertAnyLoginAccess,
  opsAuthErrorResponse,
  pickKvBinding,
} from "../lib/host.js";
import { normalizeUiLang } from "../lib/tier1.js";
import { searchTavily, formatWebContext } from "../lib/tavily.js";
import {
  WEB_CTX_HARD_CAP,
  assembleWebCtxHardCap,
  formatOfficialDirectSection,
  parseOfficialDomainFromWebCtx,
  filterTavilyPackByOfficialDomain,
} from "../lib/official-web-ctx.js";
import {
  appendOpenFailedUrlBlock,
  applyInsufficientPrefixIfNeeded,
  assembleIntelWebCtx,
  stripWebIntelInsufficientMark,
} from "../lib/intel-webctx-prefix.js";
import { enforceIntelDecisionGuard } from "../lib/web-intel-material-hints.js";
import { clientCountryFromRequest } from "../lib/route-mode.js";
import { decideWebIntelNextStep } from "../lib/web-intel-level-decide.js";
import {
  getWebIntelLoop,
  putWebIntelLoop,
  deleteWebIntelLoop,
  isLoopExpired,
  MAX_EXTRA_STEPS,
  normalizePendingQuery,
  normalizePendingUrl,
} from "../lib/web-intel-loop-store.js";
import { fetchOfficialPage, isJsShellText } from "../lib/official-web-fetch.js";

const TAVILY_STEP_MS = 8000;
const OPEN_STEP_MS = 8000;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function forbidResponse(msg) {
  return jsonResponse({ success: false, error: msg || "forbidden" }, 403);
}

async function coordTestSearchTavily(env, query, opts) {
  const hook = globalThis.__HZDV_COORD_TEST_SEARCH_TAVILY;
  if (typeof hook === "function") return hook(env, query, opts);
  return searchTavily(env, query, opts);
}

async function coordTestOpenFetch(url, opts) {
  const hook = globalThis.__HZDV_COORD_TEST_OPEN_FETCH;
  if (typeof hook === "function") return hook(url, opts);
  return fetchOfficialPage(url, "", opts);
}

async function loadAuthorizedLoop(env, request, body) {
  let phone;
  try {
    if (globalThis.__HZDV_COORD_TEST_SKIP_AUTH) {
      phone = String(body.phone || "13800000000");
    } else {
      phone = (await assertAnyLoginAccess(env, body.phone || "", request)).phone;
    }
  } catch (err) {
    return { error: opsAuthErrorResponse(err) };
  }

  const loopId = String(body.loopId || "").trim();
  if (!loopId) return { forbid: "missing_loop" };

  const kv = pickKvBinding(env);
  if (!kv) return { forbid: "no_kv" };

  const loop = await getWebIntelLoop(kv, loopId);
  if (!loop) return { forbid: "unknown_loop" };

  if (String(loop.phone || "") !== String(phone || "")) return { forbid: "phone_mismatch" };

  const msg = String(body.message || "").trim();
  if (!msg || msg !== String(loop.message || "").trim()) return { forbid: "message_mismatch" };

  if (isLoopExpired(loop)) {
    await deleteWebIntelLoop(kv, loopId);
    return { forbid: "loop_expired" };
  }

  const stepCount = Number(loop.stepCount) || 0;
  if (stepCount >= MAX_EXTRA_STEPS) {
    await deleteWebIntelLoop(kv, loopId);
    return { forbid: "step_limit" };
  }

  return { kv, loop, phone, loopId, stepCount };
}

function stepPayload(loop, extra) {
  const stepCount = Number(loop.stepCount) || 0;
  const continueLoop = stepCount < MAX_EXTRA_STEPS && !isLoopExpired(loop);
  return Object.assign(
    {
      success: true,
      webCtx: String(loop.webCtx != null ? loop.webCtx : ""),
      stepCount,
      continueLoop,
      notes: [],
    },
    extra || {}
  );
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

  const phase = String(body.phase || "").toLowerCase();
  if (phase !== "decide" && phase !== "search" && phase !== "open") {
    return jsonResponse({ success: false, error: "bad_phase" }, 400);
  }

  const auth = await loadAuthorizedLoop(env, request, body);
  if (auth.error) return auth.error;
  if (auth.forbid) return forbidResponse(auth.forbid);

  const { kv, loopId } = auth;
  let loop = auth.loop;
  const uiLang = normalizeUiLang(body.lang || body.locale || "zh");
  const notes = [];
  const ss = body.systemSettings || body.system_settings || {};
  const country = clientCountryFromRequest(request);

  if (phase === "decide") {
    if (loop.pendingDecision) return forbidResponse("pending_active");

    const decided = await decideWebIntelNextStep(env, {
      message: loop.message,
      webCtx: loop.webCtx,
      notes,
      uiLang,
      systemSettings: ss,
      country,
      stepCount: Number(loop.stepCount) || 0,
      maxSteps: MAX_EXTRA_STEPS,
    });

    if (!decided.ok) {
      loop.stepCount = (Number(loop.stepCount) || 0) + 1;
      const atLimit =
        loop.stepCount >= MAX_EXTRA_STEPS || isLoopExpired(loop);
      if (atLimit) {
        loop.webCtx = applyInsufficientPrefixIfNeeded(
          loop.webCtx,
          uiLang,
          loop.message,
          true
        );
        await deleteWebIntelLoop(kv, loopId);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: false,
            lastPhase: "decide",
            decision: { action: "stop", reason: "decision_failed" },
            error: "decision_failed",
            notes,
          })
        );
      }
      const fallback = enforceIntelDecisionGuard({
        decision: { action: "stop", reason: "decision_failed" },
        message: loop.message,
        webCtx: loop.webCtx,
        stepCount: loop.stepCount,
        maxSteps: MAX_EXTRA_STEPS,
      });
      if (fallback.action === "search" || fallback.action === "open") {
        loop.pendingDecision = {
          action: fallback.action,
          query: fallback.query || "",
          url: fallback.url || "",
        };
        await putWebIntelLoop(kv, loop);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: true,
            lastPhase: "decide",
            decision: {
              action: fallback.action,
              query: fallback.query || "",
              url: fallback.url || "",
              reason: fallback.reason || "",
            },
            notes,
          })
        );
      }
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: { action: "stop", reason: "decision_failed" },
          error: "decision_failed",
          notes,
        })
      );
    }

    loop.stepCount = (Number(loop.stepCount) || 0) + 1;
    if (decided.action === "stop") {
      loop.pendingDecision = null;
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: {
            action: "stop",
            reason: decided.reason || "",
          },
          notes,
        })
      );
    }

    if (loop.stepCount >= MAX_EXTRA_STEPS) {
      loop.pendingDecision = null;
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
      notes.push(
        uiLang === "en"
          ? "② Web-intel step limit reached"
          : "② 调研步数已达上限"
      );
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "decide",
          decision: { action: "stop", reason: decided.reason || "" },
          notes,
        })
      );
    }

    loop.pendingDecision = {
      action: decided.action,
      query: decided.query || "",
      url: decided.url || "",
    };
    await putWebIntelLoop(kv, loop);
    return jsonResponse(
      stepPayload(loop, {
        continueLoop: true,
        lastPhase: "decide",
        decision: {
          action: decided.action,
          query: decided.query,
          url: decided.url,
          reason: decided.reason || "",
        },
        notes,
      })
    );
  }

  const pending = loop.pendingDecision;
  if (!pending || !pending.action) return forbidResponse("no_pending");

  if (phase === "search") {
    if (pending.action !== "search") return forbidResponse("pending_mismatch");
    const wantQ = normalizePendingQuery(pending.query);
    const gotQ = normalizePendingQuery(body.query);
    if (!wantQ || wantQ !== gotQ) return forbidResponse("query_mismatch");

    const officialDom = parseOfficialDomainFromWebCtx(loop.webCtx);
    const tavilyOpts = {
      maxResults: 5,
      searchDepth: "basic",
      timeoutMs: TAVILY_STEP_MS,
    };
    if (officialDom) tavilyOpts.includeDomains = [officialDom];
    let pack = await coordTestSearchTavily(env, gotQ, tavilyOpts);
    if (officialDom && pack && pack.ok) {
      const before = (pack.results || []).length;
      pack = filterTavilyPackByOfficialDomain(pack, officialDom);
      const dropped = before - (pack.results || []).length;
      if (dropped > 0) {
        notes.push(
          uiLang === "en"
            ? "② Step search: dropped " + dropped + " off-domain (official domain " + officialDom + ")"
            : "② 分步检索：丢弃 " + dropped + " 条域外（官网域 " + officialDom + "）"
        );
      }
    }
    if (!pack.ok) {
      loop.pendingDecision = null;
      await putWebIntelLoop(kv, loop);
      notes.push(
        uiLang === "en" ? "② Step search failed" : "② 分步检索失败"
      );
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: false,
          lastPhase: "search",
          error: pack.error || "search_failed",
          notes,
        })
      );
    }

    const section = formatWebContext(pack, uiLang === "en" ? "en" : "zh", {
      context: "intel_step",
    });
    const merged = assembleWebCtxHardCap(
      [String(loop.webCtx || ""), section].filter(Boolean),
      WEB_CTX_HARD_CAP
    );
    loop.webCtx = merged;
    loop.pendingDecision = null;
    loop.stepCount = (Number(loop.stepCount) || 0) + 1;
    const atLimit = loop.stepCount >= MAX_EXTRA_STEPS;
    if (atLimit) {
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
    } else await putWebIntelLoop(kv, loop);
    return jsonResponse(
      stepPayload(loop, {
        continueLoop: !atLimit && !isLoopExpired(loop),
        lastPhase: "search",
        notes,
      })
    );
  }

  if (phase === "open") {
    if (pending.action !== "open") return forbidResponse("pending_mismatch");
    const wantU = normalizePendingUrl(pending.url);
    const gotU = normalizePendingUrl(body.url);
    if (!wantU || wantU !== gotU) return forbidResponse("url_mismatch");

    const opened = await coordTestOpenFetch(gotU, {
      timeoutMs: OPEN_STEP_MS,
      focusText: loop.message,
    });
    if (!opened.ok || (opened.text && isJsShellText(opened.text))) {
      loop.webCtx = appendOpenFailedUrlBlock(loop.webCtx, gotU, uiLang);
      loop.webCtx = stripWebIntelInsufficientMark(loop.webCtx);
      loop.pendingDecision = null;
      loop.stepCount = (Number(loop.stepCount) || 0) + 1;
      const atLimitOpen =
        loop.stepCount >= MAX_EXTRA_STEPS || isLoopExpired(loop);
      notes.push(
        uiLang === "en" ? "② Step open failed" : "② 分步打开失败"
      );
      if (atLimitOpen) {
        loop.webCtx = applyInsufficientPrefixIfNeeded(
          loop.webCtx,
          uiLang,
          loop.message,
          true
        );
        await deleteWebIntelLoop(kv, loopId);
        return jsonResponse(
          stepPayload(loop, {
            continueLoop: false,
            lastPhase: "open",
            decision: { action: "stop", reason: "open_failed" },
            error: opened.error || "open_failed",
            notes,
          })
        );
      }
      await putWebIntelLoop(kv, loop);
      return jsonResponse(
        stepPayload(loop, {
          continueLoop: true,
          lastPhase: "open",
          error: opened.error || "open_failed",
          notes,
        })
      );
    }

    const directRow = {
      ok: true,
      url: opened.url || gotU,
      text: opened.text || "",
    };
    const directSection = formatOfficialDirectSection(directRow, uiLang);
    const merged = assembleIntelWebCtx(
      [directSection, stripWebIntelInsufficientMark(String(loop.webCtx || ""))].filter(
        Boolean
      ),
      WEB_CTX_HARD_CAP
    );
    loop.webCtx = merged;
    loop.pendingDecision = null;
    loop.stepCount = (Number(loop.stepCount) || 0) + 1;
    const atLimit = loop.stepCount >= MAX_EXTRA_STEPS;
    if (atLimit) {
      loop.webCtx = applyInsufficientPrefixIfNeeded(
        loop.webCtx,
        uiLang,
        loop.message,
        true
      );
      await deleteWebIntelLoop(kv, loopId);
    } else await putWebIntelLoop(kv, loop);
    return jsonResponse(
      stepPayload(loop, {
        continueLoop: !atLimit && !isLoopExpired(loop),
        lastPhase: "open",
        notes,
      })
    );
  }

  return forbidResponse("bad_phase");
}