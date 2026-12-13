/**
 * GET  /api/llm-models-diag  维护诊断（模型密钥/指针）
 * POST /api/llm-models-diag  set-pointer | reset-pointer
 * Header: X-Maintenance-Secret
 */

import { pickKvBinding } from "../lib/host.js";
import { loadLlmModels } from "../lib/llm-models-store.js";
import {
  isTier2ModelInLibrary,
  readTier2PointerDiag,
  resetTier2PointerManual,
  setTier2PointerManual,
} from "../lib/tier2-preference.js";
import {
  isMaintenanceAuthorized,
  readMaintenanceSecret,
} from "../lib/llm-debug-log.js";
import {
  buildEnvProbe,
  buildModelDiagRow,
} from "../lib/llm-models-diag-lib.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readJsonBody(request) {
  try {
    return await request.json();
  } catch (e) {
    return null;
  }
}

async function loadModelsList(kv, env) {
  const loaded = await loadLlmModels(kv, env);
  let models = (loaded && loaded.models) || loaded || [];
  if (!Array.isArray(models)) models = [];
  return models;
}

async function buildDiagPayload(env, kv, models) {
  const tier2Pointer = await readTier2PointerDiag(kv);
  const withdrawn = new Set(tier2Pointer.withdrawnIds || []);
  const rows = await Promise.all(
    models.map(function (m) {
      return buildModelDiagRow(env, m, withdrawn);
    })
  );
  const envProbe = await buildEnvProbe(env, models);
  return {
    success: true,
    count: rows.length,
    models: rows,
    envProbe,
    tier2Pointer,
  };
}

export async function onRequest(context) {
  const { request, env } = context;
  const secret = readMaintenanceSecret(request);
  if (!isMaintenanceAuthorized(env, secret)) {
    return jsonResponse({ success: false, error: "Unauthorized" }, 401);
  }

  const kv = pickKvBinding(env);
  if (!kv) {
    return jsonResponse(
      { success: false, error: "KV not configured" },
      503
    );
  }

  if (request.method === "GET") {
    let models = [];
    try {
      models = await loadModelsList(kv, env);
    } catch (e) {
      return jsonResponse(
        {
          success: false,
          error: "load models failed: " + String((e && e.message) || e),
        },
        500
      );
    }
    const payload = await buildDiagPayload(env, kv, models);
    return jsonResponse(payload);
  }

  if (request.method === "POST") {
    const body = await readJsonBody(request);
    const action = body && String(body.action || "").trim();
    let models = [];
    try {
      models = await loadModelsList(kv, env);
    } catch (e) {
      return jsonResponse(
        {
          success: false,
          error: "load models failed: " + String((e && e.message) || e),
        },
        500
      );
    }

    if (action === "set-pointer") {
      const modelId = String((body && body.modelId) || "").trim();
      if (!modelId) {
        return jsonResponse(
          { success: false, error: "缺少 modelId" },
          400
        );
      }
      if (!isTier2ModelInLibrary(models, modelId)) {
        return jsonResponse(
          {
            success: false,
            error: "modelId 不在当前第二梯队模型库中：" + modelId,
          },
          400
        );
      }
      const wrote = await setTier2PointerManual(kv, modelId);
      if (!wrote.ok) {
        return jsonResponse(
          { success: false, error: wrote.error || "写入失败" },
          500
        );
      }
      const tier2Pointer = await readTier2PointerDiag(kv);
      return jsonResponse({
        success: true,
        action: "set-pointer",
        modelId,
        tier2Pointer,
      });
    }

    if (action === "reset-pointer") {
      const cleared = await resetTier2PointerManual(kv);
      if (!cleared.ok) {
        return jsonResponse(
          { success: false, error: cleared.error || "删除失败" },
          500
        );
      }
      const tier2Pointer = await readTier2PointerDiag(kv);
      return jsonResponse({
        success: true,
        action: "reset-pointer",
        tier2Pointer,
      });
    }

    return jsonResponse(
      { success: false, error: "Unknown action: " + (action || "(empty)") },
      400
    );
  }

  return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
}