/**
 * GET /api/llm-models-diag
 * Header: X-Maintenance-Secret
 * 不返回任何密钥值。
 */

import { pickKvBinding } from "../lib/host.js";
import { loadLlmModels } from "../lib/llm-models-store.js";
import { readTier2PointerDiag } from "../lib/tier2-preference.js";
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

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "GET") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  const secret = readMaintenanceSecret(request);
  if (!isMaintenanceAuthorized(env, secret)) {
    return jsonResponse({ success: false, error: "Unauthorized" }, 401);
  }

  const kv = pickKvBinding(env);
  let models = [];
  try {
    const loaded = await loadLlmModels(kv, env);
    models = (loaded && loaded.models) || loaded || [];
    if (!Array.isArray(models)) models = [];
  } catch (e) {
    return jsonResponse(
      { success: false, error: "load models failed: " + String((e && e.message) || e) },
      500
    );
  }

  const tier2Pointer = await readTier2PointerDiag(kv);
  const withdrawn = new Set(tier2Pointer.withdrawnIds || []);
  const rows = models.map(function (m) {
    return buildModelDiagRow(env, m, withdrawn);
  });
  const envProbe = buildEnvProbe(env, models);

  return jsonResponse({
    success: true,
    count: rows.length,
    models: rows,
    envProbe,
    tier2Pointer,
  });
}