/**
 * LLM 模型库（第一/二/三梯队，全部可编辑）
 * GET  /api/llm-models              公开列表（供 agent 选择）
 * GET  /api/llm-models?admin=1&phone=  运维完整列表
 * PUT  /api/llm-models  JSON { phone, models: [...] }  全量保存
 * POST /api/llm-models  JSON { phone, action, ... }   增删改排序
 */

import {
  pickKvBinding,
  kvBindingHint,
  assertOpsAccess,
  opsAuthErrorResponse,
} from "../lib/host.js";
import {
  loadLlmModels,
  normalizeModel,
  reindexTierOrders,
  saveLlmModels,
  sortModels,
  toPickerItems,
} from "../lib/llm-models-store.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch (e) {
    return null;
  }
}

function phoneOf(request, body) {
  const u = new URL(request.url);
  return (
    (body && body.phone) ||
    u.searchParams.get("phone") ||
    ""
  );
}

/** 日志用手机号脱敏（不落完整手机号） */
function maskPhone(phone) {
  const s = String(phone || "");
  if (!s) return "(none)";
  if (s.length <= 4) return s.slice(0, 1) + "***";
  return s.slice(0, 3) + "****" + s.slice(-4);
}

/**
 * 保存前校验：缺 modelId / baseUrl 的行必须显式报错，禁止静默丢行。
 * 口径与 saveLlmModels 里的 filter(m.modelId && m.baseUrl) 等价，但先用
 * normalizeModel 预演一遍（「URL 误贴进密钥栏」这类可自动纠正的情况先纠正再判定）。
 * 不改 KV key 名、绑定名，也不改写入 payload 的形状。
 */
function invalidRows(list) {
  const bad = [];
  (list || []).forEach((m) => {
    const x = normalizeModel(m);
    if (!x.modelId || !x.baseUrl) {
      const missing = [];
      if (!x.modelId) missing.push("Model ID");
      if (!x.baseUrl) missing.push("Base URL");
      bad.push({
        id: x.id,
        tier: x.tier,
        label: x.label || x.modelId || "(未命名)",
        missing: missing.join(" + "),
      });
    }
  });
  return bad;
}

function invalidRowsError(bad) {
  return (
    bad
      .map((b) => "第" + b.tier + "梯队「" + b.label + "」缺少 " + b.missing)
      .join("；") + "，本次未保存（请补全后再试）"
  );
}

export async function onRequest(context) {
  const { request, env } = context;
  const kv = pickKvBinding(env);
  if (!kv) {
    return jsonResponse({ success: false, error: "KV not configured", hint: kvBindingHint() }, 503);
  }

  try {
    if (request.method === "GET") {
      const url = new URL(request.url);
      const admin = url.searchParams.get("admin") === "1";
      const { models, seeded, migrated, updatedAt } = await loadLlmModels(kv, env);
      if (admin) {
        await assertOpsAccess(env, phoneOf(request, null), request);
        console.log(
          "[llm-models] GET admin models=" + models.length + " updatedAt=" + updatedAt
        );
        return jsonResponse({
          success: true,
          models,
          seeded: !!seeded,
          migrated: !!migrated,
          updatedAt,
        });
      }
      return jsonResponse({
        success: true,
        models: toPickerItems(models),
        seeded: !!seeded,
        updatedAt,
      });
    }

    if (request.method === "PUT") {
      const body = await readJson(request);
      if (!body) return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
      await assertOpsAccess(env, phoneOf(request, body), request);
      const models = body.models || [];
      const bad = invalidRows(models);
      if (bad.length) {
        console.log("[llm-models] reject PUT invalid rows " + JSON.stringify(bad));
        return jsonResponse(
          {
            success: false,
            error: invalidRowsError(bad),
            errorCode: "MODEL_ROW_INVALID",
            rows: bad,
          },
          400
        );
      }
      const saved = await saveLlmModels(kv, models);
      console.log(
        "[llm-models] PUT ok models=" + saved.models.length +
          " updatedAt=" + saved.updatedAt +
          " phone=" + maskPhone(phoneOf(request, body))
      );
      return jsonResponse({ success: true, models: saved.models, updatedAt: saved.updatedAt });
    }

    if (request.method === "POST") {
      const body = await readJson(request);
      if (!body) return jsonResponse({ success: false, error: "Invalid JSON" }, 400);
      await assertOpsAccess(env, phoneOf(request, body), request);
      const action = String(body.action || "").trim();
      console.log(
        "[llm-models] POST action=" + (action || "-") +
          " id=" + String(body.id || (body.model && body.model.id) || "") +
          " phone=" + maskPhone(phoneOf(request, body))
      );
      const loaded = await loadLlmModels(kv, env);
      let list = loaded.models.slice();

      if (action === "add" || action === "create") {
        const m = normalizeModel(body.model || body);
        const badAdd = invalidRows([m]);
        if (badAdd.length) {
          console.log("[llm-models] reject add invalid " + JSON.stringify(badAdd));
          return jsonResponse(
            {
              success: false,
              error: invalidRowsError(badAdd),
              errorCode: "MODEL_ROW_INVALID",
              rows: badAdd,
            },
            400
          );
        }
        const sameTier = list.filter((x) => x.tier === m.tier);
        m.order =
          sameTier.length === 0
            ? 0
            : Math.max(...sameTier.map((x) => x.order)) + 1;
        list.push(m);
      } else if (action === "update") {
        const id = String(body.id || (body.model && body.model.id) || "").trim();
        const idx = list.findIndex((x) => x.id === id);
        if (idx < 0) return jsonResponse({ success: false, error: "模型不存在" }, 404);
        const patch = body.model || body;
        list[idx] = normalizeModel({ ...list[idx], ...patch, id });
      } else if (action === "delete" || action === "remove") {
        const id = String(body.id || "").trim();
        list = list.filter((x) => x.id !== id);
      } else if (action === "move") {
        const id = String(body.id || "").trim();
        const direction = String(body.direction || "").trim(); // up | down
        const idx = list.findIndex((x) => x.id === id);
        if (idx < 0) return jsonResponse({ success: false, error: "模型不存在" }, 404);
        const tier = list[idx].tier;
        const peers = sortModels(list.filter((x) => x.tier === tier));
        const pidx = peers.findIndex((x) => x.id === id);
        const swapWith = direction === "up" ? pidx - 1 : pidx + 1;
        if (swapWith < 0 || swapWith >= peers.length) {
          return jsonResponse({ success: true, models: sortModels(list) });
        }
        const a = peers[pidx].order;
        peers[pidx].order = peers[swapWith].order;
        peers[swapWith].order = a;
        const map = {};
        peers.forEach((p) => {
          map[p.id] = p.order;
        });
        list = list.map((m) => (map[m.id] == null ? m : { ...m, order: map[m.id] }));
      } else if (action === "reset_seed") {
        list = (await import("../lib/llm-models-store.js")).defaultLlmModelsSeed(env);
      } else {
        return jsonResponse({ success: false, error: "Unknown action" }, 400);
      }

      // 保存前显式校验：缺 modelId / baseUrl 的行必须报错，禁止静默丢行
      const bad = invalidRows(list);
      if (bad.length) {
        console.log("[llm-models] reject " + action + " invalid rows " + JSON.stringify(bad));
        return jsonResponse(
          {
            success: false,
            error: invalidRowsError(bad),
            errorCode: "MODEL_ROW_INVALID",
            rows: bad,
          },
          400
        );
      }
      const saved = await saveLlmModels(kv, reindexTierOrders(list));
      console.log(
        "[llm-models] " + action + " ok models=" + saved.models.length +
          " updatedAt=" + saved.updatedAt +
          " phone=" + maskPhone(phoneOf(request, body))
      );
      return jsonResponse({ success: true, models: saved.models, updatedAt: saved.updatedAt });
    }

    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  } catch (err) {
    if (err && err.status) {
      console.warn(
        "[llm-models] denied status=" + err.status + " " + String((err && err.message) || err)
      );
      return opsAuthErrorResponse(err);
    }
    console.error("llm-models:", err);
    return jsonResponse({ success: false, error: String((err && err.message) || err) }, 500);
  }
}
