/**
 * POST /api/llm-intent
 * 仅跑意图分类（短请求），供前端先展示跟踪，再另调 /api/llm-chat 生成回复。
 *
 * Body: { phone, message, lang?, ocr?, planner?, systemSettings? }
 * Returns: { success, intent, notes, model }；planner 成功时另含 plan、fallback
 */

import {
  assertAnyLoginAccess,
  opsAuthErrorResponse,
  pickKvBinding,
} from "../lib/host.js";
import { detectTextLang, normalizeUiLang } from "../lib/tier1.js";
import {
  classifyIntent,
  intentChannelSuffix,
  applyIntentCatalogGuard,
  currentUserUtterance,
} from "../lib/intent.js";
import {
  clientCountryFromRequest,
  formatRouteModeNote,
  resolveRouteDecision,
} from "../lib/route-mode.js";
import { loadLlmModels } from "../lib/llm-models-store.js";
import {
  normalizeClientContext,
  clientContextNote,
} from "../lib/client-context.js";
import {
  buildPlanPrompt,
  parsePlan,
  mapPlanToIntent,
  pickPlannerModels,
  sanitizePlannerAttemptError,
  plannerEnabled,
  plannerCanarySelected,
  callPlanner,
  FALLBACK_INTENT,
} from "../lib/turn-plan.js";
import { readModelRuntimeMap } from "../lib/model-policy.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function normalizeOcrForClassify(ocr) {
  if (!ocr || typeof ocr !== "object") return { present: false, text: "" };
  const text = String(ocr.text_llm || ocr.text || "").trim();
  return { present: !!text, text: text.slice(0, 6000) };
}

function buildClassifyPayload(message, ocr, history) {
  const classifyText = ocr.present ? message + "\n" + ocr.text : message;
  let classifyPayload = classifyText;
  if (history.length) {
    const lines = [];
    let budget = 600;
    for (let i = Math.max(0, history.length - 6); i < history.length; i++) {
      const row = history[i];
      if (!row) continue;
      const role = row.role === "assistant" ? "助手" : "用户";
      let t = String(row.content || row.text || "").trim();
      if (!t || /^思考中|^Thinking/i.test(t)) continue;
      t = t.slice(0, 120);
      if (budget - t.length < 0) break;
      budget -= t.length;
      lines.push(role + "：" + t);
    }
    if (lines.length) {
      classifyPayload =
        "【近期对话】\n" + lines.join("\n") + "\n【当前】\n" + classifyText;
    }
  }
  return classifyPayload;
}

async function loadModelsFromKv(env) {
  let models = [];
  try {
    const kv = pickKvBinding(env);
    if (kv) {
      const loaded = await loadLlmModels(kv, env);
      models = loaded.models || [];
    }
  } catch (eModels) {
    models = [];
  }
  return models;
}

async function classifyIntentWithTimeout(env, payload, opts, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      classifyIntent(env, payload, opts),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("classify_timeout")),
          timeoutMs
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildIntentNotes(intent, uiLang, prefix) {
  const notes = [];
  const p = prefix || "① ";
  const ch = intentChannelSuffix(intent);
  if (intent.via || intent.label) {
    notes.push(
      uiLang === "en"
        ? p + "Classifier → " + (intent.label || intent.via || "")
        : p + "分类器 → " + (intent.label || intent.via || "")
    );
  }
  if (intent.tier) {
    notes.push(
      uiLang === "en"
        ? p +
          "Intent → tier" +
          intent.tier +
          ch +
          " · " +
          (intent.latencyMs || 0) +
          "ms"
        : p +
          "意图 → tier" +
          intent.tier +
          ch +
          " · " +
          (intent.latencyMs || 0) +
          "ms"
    );
  } else {
    notes.push(
      uiLang === "en"
        ? p + "Intent failed (" + (intent.error || "error") + ")"
        : p + "意图失败（" + (intent.error || "错误") + "）"
    );
  }
  notes.push(
    intent.catalog
      ? uiLang === "en"
        ? "Step 1 intent done → next: site catalog / showcase"
        : "① 意图完成 → 下一步：站内目录 / 主展区"
      : intent.web
        ? uiLang === "en"
          ? "Step 1/3 intent done → next: web search"
          : "① 意图完成 → 下一步：联网检索"
        : uiLang === "en"
          ? "Step 1/2 intent done → next: generate"
          : "① 意图完成 → 下一步：生成回答"
  );
  return notes;
}

function intentJson(intent) {
  return {
    tier: intent.tier,
    catalog: !!intent.catalog,
    web: !!intent.web,
    latencyMs: intent.latencyMs || 0,
    raw: intent.raw || "",
    error: intent.error || null,
    via: intent.via || null,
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
  const ocr = normalizeOcrForClassify(body.ocr);
  const history = Array.isArray(body.history) ? body.history : [];
  const classifyPayload = buildClassifyPayload(message, ocr, history);
  const systemSettings = body.systemSettings || body.system_settings || {};
  const country = clientCountryFromRequest(request);
  const routeDecision = resolveRouteDecision(systemSettings, env, { country });
  const routeMode = routeDecision.mode;
  const clientContext = normalizeClientContext(body);

  const usePlanner =
    plannerEnabled(body) ||
    plannerCanarySelected({
      env,
      body,
      phone: body.phone,
      message,
      systemSettings,
    });

  let models = [];
  if (usePlanner || routeMode === "cf") {
    models = await loadModelsFromKv(env);
  }

  if (usePlanner) {
    const notes = [];
    notes.push("① " + formatRouteModeNote(routeDecision, uiLang));
    const ccNote = clientContextNote(clientContext, uiLang);
    if (ccNote) notes.push(ccNote);

    const started = Date.now();
    const kvPlanner = pickKvBinding(env);
    let plannerRuntime = {};
    if (kvPlanner && models.length) {
      plannerRuntime = await readModelRuntimeMap(
        kvPlanner,
        models.map((m) => m.modelId).filter(Boolean)
      );
    }
    const plannerTargets = pickPlannerModels(env, models, plannerRuntime).slice(
      0,
      2
    );
    const plannerDeadline = started + 7000;
    const remainPlanner = () => Math.max(0, plannerDeadline - Date.now());
    let plannerMs = 0;
    const plannerFailures = [];

    const prompt = buildPlanPrompt({
      message,
      history,
      clientContext,
      systemSettings,
    });

    let plannerAttempted = false;
    if (plannerTargets.length) {
      for (let ti = 0; ti < plannerTargets.length; ti++) {
        const target = plannerTargets[ti];
        const hasMore = ti + 1 < plannerTargets.length;
        const rem = remainPlanner();
        if (rem < 1500) break;
        const tmo = hasMore
          ? Math.min(4000, Math.max(0, rem - 2500))
          : rem;
        if (tmo < 1500) break;
        plannerAttempted = true;
        const pr = await callPlanner(env, target, prompt, tmo);
        plannerMs = Date.now() - started;
        if (pr.ok) {
          const parsed = parsePlan(pr.raw);
          if (parsed.ok) {
            const intent = mapPlanToIntent(parsed.plan);
            // 确定性否定守卫：planner 误判外部公司简介/泛化举例追问为 catalog 时同步修正 intent 与 plan.need
            //（传含历史的 classifyPayload，泛化举例追问按上文主题继承判断）
            const guardPayload = history.length
              ? "【近期对话】\n" +
                history
                  .map((h) => `${h.role || ""}：${h.content || h.text || ""}`)
                  .join("\n") +
                "\n【当前】\n" +
                message
              : message;
            const guarded = applyIntentCatalogGuard(intent, guardPayload);
            if (guarded !== intent) {
              intent.catalog = guarded.catalog;
              intent.web = guarded.web;
              intent.tier = guarded.tier;
              if (parsed.plan.need === "catalog") {
                parsed.plan.need = guarded.web ? "web" : "chat";
              }
            }
            intent.latencyMs = plannerMs;
            intent.label = target.label || target.modelId;
            if (parsed.reason) {
              notes.push(
                uiLang === "en"
                  ? "① Planner: " + parsed.reason
                  : "① 规划器：" + parsed.reason
              );
            }
            notes.push(
              uiLang === "en"
                ? "① Plan → need=" +
                  parsed.plan.need +
                  " · queries=" +
                  (parsed.plan.queries || []).length
                : "① 规划 → need=" +
                  parsed.plan.need +
                  " · 查询词=" +
                  (parsed.plan.queries || []).length
            );
            notes.push(
              uiLang === "en"
                ? "Step 1 plan done → next pipeline by need"
                : "① 规划完成 → 按 need 进入后续步骤"
            );
            return jsonResponse({
              success: true,
              phase: "intent",
              routeMode,
              routeDecision,
              plan: parsed.plan,
              intent: intentJson(intent),
              fallback: false,
              notes,
              latencyMs: plannerMs,
              model: {
                id: target.id || "planner",
                label: target.label || target.modelId,
                modelId: target.modelId,
                tier: target.tier || 2,
                via: "planner",
                uiLang,
                replyLang,
              },
            });
          }
          plannerFailures.push(
            target.modelId + ":" + sanitizePlannerAttemptError(parsed.error)
          );
        } else {
          plannerFailures.push(
            target.modelId + ":" + sanitizePlannerAttemptError(pr.error)
          );
        }
        if (remainPlanner() >= 1500 && hasMore) continue;
        break;
      }
      if (plannerFailures.length) {
        const detail = plannerFailures.join(uiLang === "en" ? ";" : "；");
        notes.push(
          uiLang === "en"
            ? "① Planner failed (" + detail + ") → fallback classify (3s)"
            : "① 规划失败（" + detail + "）→ 回退 1.5B 分类（3s）"
        );
      } else if (!plannerAttempted) {
        notes.push(
          uiLang === "en"
            ? "① Planner failed (timeout) → fallback classify (3s)"
            : "① 规划失败（timeout）→ 回退 1.5B 分类（3s）"
        );
      }
    } else {
      notes.push(
        uiLang === "en"
          ? "① No planner model → fallback classify (3s)"
          : "① 无规划模型 → 回退 1.5B 分类（3s）"
      );
    }

    const elapsed = Date.now() - started;
    const classifyMs = Math.min(3000, Math.max(500, 10000 - elapsed));
    try {
      const intent = await classifyIntentWithTimeout(
        env,
        classifyPayload,
        { routeMode, systemSettings, models, country, clientContext },
        classifyMs
      );
      notes.push.apply(notes, buildIntentNotes(intent, uiLang, "① "));
      return jsonResponse({
        success: true,
        phase: "intent",
        routeMode,
        routeDecision,
        intent: intentJson(intent),
        fallback: true,
        notes,
        latencyMs: elapsed + (intent.latencyMs || 0),
        model: {
          id: "auto",
          label: intent.label || "Auto",
          modelId: "",
          tier: intent.tier || 0,
          via: intent.via || "intent",
          uiLang,
          replyLang,
        },
      });
    } catch (eFb) {
      notes.push(
        uiLang === "en"
          ? "① Fallback classify timeout → default tier2"
          : "① 回退分类超时 → 默认 tier2"
      );
      const intent = { ...FALLBACK_INTENT, latencyMs: Date.now() - started };
      return jsonResponse({
        success: true,
        phase: "intent",
        routeMode,
        routeDecision,
        intent: intentJson(intent),
        fallback: true,
        notes,
        latencyMs: intent.latencyMs,
        model: {
          id: "auto",
          label: "Fallback",
          modelId: "",
          tier: 2,
          via: "fallback",
          uiLang,
          replyLang,
        },
      });
    }
  }

  try {
    const intent = await classifyIntent(env, classifyPayload, {
      routeMode,
      systemSettings,
      models,
      country,
      clientContext,
    });
    const notes = [];
    notes.push("① " + formatRouteModeNote(routeDecision, uiLang));
    const ccNote = clientContextNote(clientContext, uiLang);
    if (ccNote) notes.push(ccNote);
    if (intent.via || intent.label) {
      notes.push(
        uiLang === "en"
          ? "① Classifier → " + (intent.label || intent.via || "")
          : "① 分类器 → " + (intent.label || intent.via || "")
      );
    }
    const ch = intentChannelSuffix(intent);
    if (intent.tier) {
      notes.push(
        uiLang === "en"
          ? "① Intent → tier" +
            intent.tier +
            ch +
            " · " +
            intent.latencyMs +
            "ms" +
            (intent.raw ? ' · raw "' + intent.raw + '"' : "")
          : "① 意图 → tier" +
            intent.tier +
            ch +
            " · " +
            intent.latencyMs +
            "ms" +
            (intent.raw ? " · 原文「" + intent.raw + "」" : "")
      );
      notes.push(
        intent.catalog
          ? uiLang === "en"
            ? "Step 1 intent done → next: site catalog / showcase"
            : "① 意图完成 → 下一步：站内目录 / 主展区"
          : intent.web
            ? uiLang === "en"
              ? "Step 1/3 intent done → next: web search"
              : "① 意图完成 → 下一步：联网检索"
            : uiLang === "en"
              ? "Step 1/2 intent done → next: generate"
              : "① 意图完成 → 下一步：生成回答"
      );
    } else {
      notes.push(
        uiLang === "en"
          ? "① Intent failed (" +
            (intent.error || "error") +
            ")" +
            (intent.raw ? ' · raw "' + intent.raw + '"' : "") +
            " · " +
            (intent.latencyMs || 0) +
            "ms"
          : "① 意图失败（" +
            (intent.error || "错误") +
            "）" +
            (intent.raw ? " · 原文「" + intent.raw + "」" : "") +
            " · " +
            (intent.latencyMs || 0) +
            "ms"
      );
      notes.push(
        uiLang === "en"
          ? "Intent unavailable → default route (classifier not used)"
          : "① 意图不可用 → 走默认路径（未走分类器）"
      );
    }

    return jsonResponse({
      success: true,
      phase: "intent",
      routeMode,
      routeDecision,
      intent: intentJson(intent),
      notes,
      latencyMs: intent.latencyMs || 0,
      model: {
        id: "auto",
        label: intent.label || "Auto",
        modelId: "",
        tier: intent.tier || 0,
        via: intent.via || "intent",
        uiLang,
        replyLang,
      },
    });
  } catch (e) {
    console.error("llm-intent:", e);
    return jsonResponse(
      {
        success: false,
        phase: "intent",
        error: String((e && e.message) || e || "intent failed"),
      },
      500
    );
  }
}
