/**
 * GET  /api/llm-models-diag  维护诊断（模型密钥 / policy 运行态）
 * POST — 已移除 tier2 指针 set/reset
 * Header: X-Maintenance-Secret
 */

import { pickKvBinding } from "../lib/host.js";
import { loadLlmModels } from "../lib/llm-models-store.js";
import { readTier2WithdrawnIds } from "../lib/tier2-preference.js";
import { readModelPolicyDiag } from "../lib/model-policy.js";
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
  const modelPolicy = await readModelPolicyDiag(kv, models, readTier2WithdrawnIds);
  const withdrawn = new Set(modelPolicy.withdrawnIds || []);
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
    modelPolicy,
    tier2Pointer: {
      deprecated: true,
      withdrawnIds: modelPolicy.withdrawnIds,
    },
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
    if (action === "set-pointer" || action === "reset-pointer") {
      return jsonResponse(
        {
          success: false,
          error:
            "tier2 pointer 已移除；请依赖 model-policy 冷却与 withdrawn 列表",
          deprecated: true,
        },
        410
      );
    }
    return jsonResponse(
      { success: false, error: "Unknown action: " + (action || "(empty)") },
      400
    );
  }

  return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
}