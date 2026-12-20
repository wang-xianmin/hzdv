/**
 * 后台免费模型 worker + 3–5% 付费预算帽（宿主侧 functions/lib）。
 *
 * 口径：当日后台任务的付费调用占比帽。免费模型优先（最多尝试 2 个），
 * 只有免费候选全失败/不可用后才用付费兜底（最多 1 个），且当日付费调用数
 * 严格 <= floor(runs * percent / 100)，percent 由 env BACKGROUND_BUDGET_PERCENT
 * 或 systemSettings.backgroundBudgetPercent 给出并 clamp 到 3–5（默认 5）。
 * 记账表 agent_background_budget 在 D1，付费尝试前用条件 UPDATE 原子抢占。
 *
 * KV 全程只读：模型库与冷却运行态均只读加载，绝不写 KV。
 * 异常不向调用方抛出，统一收敛为结构化结果 { ok:false, error, attempts, budget }。
 */
import { loadLlmModels } from "../../agent/functions/lib/llm-models-store.js";
import {
  pickModelQueue,
  readModelRuntimeMap,
  POLICY_MODEL_IDS,
} from "../../agent/functions/lib/model-policy.js";
import {
  chatCompletions,
  extractAssistantText,
  resolveApiKey,
} from "../../agent/functions/lib/openai-compat.js";
import { createRoundDeadline } from "../../agent/functions/lib/llm-round-deadline.js";
import { pickD1Binding } from "./cloudflare-bindings.js";
import { pickKvBinding } from "./kv-binding.js";
import { ensureBackgroundBudgetTable } from "./d1-schema.js";

export const BACKGROUND_PAID_PERCENT_MIN = 3;
export const BACKGROUND_PAID_PERCENT_MAX = 5;
export const BACKGROUND_PAID_PERCENT_DEFAULT = 5;
export const BACKGROUND_FREE_MAX_ATTEMPTS = 2;
export const BACKGROUND_PAID_MAX_ATTEMPTS = 1;
export const BACKGROUND_TOTAL_BUDGET_MS = 20000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 解析付费占比帽百分比：env 优先于 systemSettings，非法/缺省默认 5，clamp 3–5 */
export function resolveBackgroundPaidPercent(env, systemSettings) {
  const candidates = [
    env && env.BACKGROUND_BUDGET_PERCENT,
    systemSettings && systemSettings.backgroundBudgetPercent,
  ];
  for (const raw of candidates) {
    if (raw == null || String(raw).trim() === "") continue;
    const n = Number(raw);
    if (!Number.isFinite(n)) continue;
    return Math.min(
      BACKGROUND_PAID_PERCENT_MAX,
      Math.max(BACKGROUND_PAID_PERCENT_MIN, n)
    );
  }
  return BACKGROUND_PAID_PERCENT_DEFAULT;
}

/** Asia/Shanghai（UTC+8）日界 YYYY-MM-DD，纯函数（与进程时区无关） */
export function backgroundDayKey(nowMs) {
  const t = new Date((Number(nowMs) || Date.now()) + SHANGHAI_OFFSET_MS);
  return t.toISOString().slice(0, 10);
}

/** 当日允许的付费调用数上限：floor(runs * percent / 100) */
export function backgroundPaidAllowance(runs, percent) {
  const r = Math.max(0, Math.floor(Number(runs) || 0));
  const p = Number(percent);
  const pct = Number.isFinite(p) ? p : BACKGROUND_PAID_PERCENT_DEFAULT;
  return Math.floor((r * pct) / 100);
}

function isFreeModel(model) {
  return POLICY_MODEL_IDS.free.includes(String((model && model.modelId) || "").trim());
}

/**
 * 构建后台候选队列：过滤无效/停用/无密钥模型，再走 pickModelQueue(task=background)，
 * 并拆分为 freeCandidates（优先）与 paidCandidates。
 * @returns {{ queue: object[], freeCandidates: object[], paidCandidates: object[],
 *   usable: object[], excluded: {modelId:string,reason:string}[], business: boolean }}
 */
export function buildBackgroundQueue(models, opts) {
  const o = opts || {};
  const env = o.env || {};
  const now = Number(o.now != null ? o.now : Date.now());
  const runtime = o.runtime || {};
  const excluded = [];
  const usable = [];
  for (const m of models || []) {
    const modelId = String((m && m.modelId) || "").trim();
    if (!m || !modelId || !String(m.baseUrl || "").trim()) {
      excluded.push({ modelId: modelId || "", reason: "invalid" });
      continue;
    }
    if (m.enabled === false) {
      excluded.push({ modelId, reason: "disabled" });
      continue;
    }
    if (String(m.baseUrl).includes("{WorkspaceId}")) {
      excluded.push({ modelId, reason: "workspace_placeholder" });
      continue;
    }
    if (!String(resolveApiKey(env, m.apiKeyEnv) || "").trim()) {
      excluded.push({ modelId, reason: "no_key" });
      continue;
    }
    usable.push(m);
  }
  const picked = pickModelQueue({ models: usable, task: "background", now, runtime });
  for (const e of picked.excluded || []) excluded.push(e);
  return {
    queue: picked.queue,
    freeCandidates: picked.queue.filter(isFreeModel),
    paidCandidates: picked.queue.filter((m) => !isFreeModel(m)),
    usable,
    excluded,
    business: picked.business,
  };
}

const RUN_UPSERT_SQL =
  "INSERT INTO agent_background_budget (day, runs, paid_calls, updated_at) VALUES (?, 1, 0, ?) " +
  "ON CONFLICT(day) DO UPDATE SET runs = runs + 1, updated_at = excluded.updated_at";
const SELECT_BUDGET_SQL =
  "SELECT runs, paid_calls FROM agent_background_budget WHERE day = ?";
const CLAIM_PAID_SQL =
  "UPDATE agent_background_budget SET paid_calls = paid_calls + 1, updated_at = ? " +
  "WHERE day = ? AND paid_calls < CAST((runs * ?) / 100 AS INTEGER)";

async function readBudgetRow(d1, day) {
  const rs = await d1.prepare(SELECT_BUDGET_SQL).bind(day).all();
  const row = rs && rs.results && rs.results[0];
  return row || null;
}

/** 原子抢占一次付费调用额度：条件 UPDATE 成功（changes>0）才可发起付费调用 */
async function claimPaidSlot(d1, day, percent, nowMs) {
  const rs = await d1
    .prepare(CLAIM_PAID_SQL)
    .bind(nowMs, day, percent)
    .run();
  const changes = Number(rs && rs.meta && rs.meta.changes) || 0;
  return changes > 0;
}

async function attemptCandidate(ctx, model, via) {
  const started = Date.now();
  const remaining = ctx.budgetMs - (Date.now() - ctx.startedAt);
  if (remaining <= 0) {
    return {
      attempt: {
        modelId: model.modelId,
        via,
        ok: false,
        error: "budget_exhausted",
        latencyMs: 0,
      },
      text: "",
    };
  }
  // 整轮剩余墙钟 deadline：chatCompletions 的 finish=length 内部重试也受
  // 同一剩余预算约束（roundDeadline 剩余不足时重试门控生效，不会穿透总预算）
  const roundDeadline = createRoundDeadline(remaining, Date.now());
  const apiKey = resolveApiKey(ctx.env, model.apiKeyEnv);
  let result = null;
  try {
    result = await ctx.chatFn({
      baseUrl: model.baseUrl,
      apiKey,
      model: model.modelId,
      messages: ctx.messages,
      temperature: ctx.temperature,
      max_tokens: ctx.maxTokens,
      timeoutMs: Math.max(1, Math.min(ctx.timeoutMs, remaining)),
      roundDeadline,
    });
  } catch (e) {
    return {
      attempt: {
        modelId: model.modelId,
        via,
        ok: false,
        error: String((e && e.message) || e),
        latencyMs: Date.now() - started,
      },
      text: "",
    };
  }
  const latencyMs =
    result && Number.isFinite(Number(result.latencyMs))
      ? Number(result.latencyMs)
      : Date.now() - started;
  if (!result || result.ok === false) {
    return {
      attempt: {
        modelId: model.modelId,
        via,
        ok: false,
        error: String((result && result.error) || "upstream_failed"),
        latencyMs,
      },
      text: "",
    };
  }
  const text = String(
    extractAssistantText(result.data) || result.text || ""
  ).trim();
  if (!text) {
    return {
      attempt: { modelId: model.modelId, via, ok: false, error: "empty_output", latencyMs },
      text: "",
    };
  }
  if (ctx.validateText) {
    let valid = false;
    try {
      valid = !!ctx.validateText(text);
    } catch (e) {
      valid = false;
    }
    if (!valid) {
      return {
        attempt: {
          modelId: model.modelId,
          via,
          ok: false,
          error: "validate_failed",
          latencyMs,
        },
        text: "",
      };
    }
  }
  return {
    attempt: { modelId: model.modelId, via, ok: true, latencyMs },
    text,
  };
}

/**
 * 运行一次后台模型任务（免费优先 + 付费占比帽兜底）。
 * @param {object} env Pages 环境变量
 * @param {object} opts { kv, d1, messages, temperature?, maxTokens?/max_tokens?,
 *   timeoutMs?, budgetMs?, validateText?, taskName?, systemSettings?, now?,
 *   models?, runtime?, freeMaxAttempts?, paidMaxAttempts?,
 *   deps?: { loadModels?, readRuntime?, chatFn? }, chatFn? }
 * @returns {Promise<{ok:boolean, text?:string, modelId?:string, via?:string,
 *   usedPaid:boolean, attempts:object[], budget:object, error?:string}>}
 * usedPaid 表示本次运行是否消费过付费调用额度：只要发生过付费尝试（已原子抢占
 * 并计入 budget.paid_calls）即为 true，付费调用失败时也为 true；
 * budget.paid_calls 为当日付费调用数的权威记账。
 */
export async function runBackgroundModelTask(env, opts) {
  const o = opts || {};
  const e = env || {};
  const now = Number(o.now != null ? o.now : Date.now());
  const percent = resolveBackgroundPaidPercent(e, o.systemSettings);
  const day = backgroundDayKey(now);
  const budget = {
    day,
    percent,
    runs: 0,
    paid_calls: 0,
    allowance: 0,
    enforced: false,
  };
  const attempts = [];
  const messages = o.messages;
  if (!Array.isArray(messages) || !messages.length) {
    return { ok: false, error: "messages_required", usedPaid: false, attempts, budget };
  }
  const startedAt = Date.now();
  const budgetMs = Number(o.budgetMs) > 0 ? Number(o.budgetMs) : BACKGROUND_TOTAL_BUDGET_MS;
  const ctx = {
    env: e,
    messages,
    temperature: o.temperature != null ? Number(o.temperature) : 0,
    maxTokens:
      Number(o.maxTokens != null ? o.maxTokens : o.max_tokens) > 0
        ? Number(o.maxTokens != null ? o.maxTokens : o.max_tokens)
        : 512,
    timeoutMs: Number(o.timeoutMs) > 0 ? Number(o.timeoutMs) : 10000,
    validateText: typeof o.validateText === "function" ? o.validateText : null,
    chatFn:
      (o.deps && o.deps.chatFn) ||
      o.chatFn ||
      chatCompletions,
    budgetMs,
    startedAt,
  };

  // 每次运行开始：D1 原子增 runs 并读取当日记账；D1 不可用时免费仍可跑、付费关闭
  let d1 = null;
  try {
    d1 = o.d1 !== undefined ? o.d1 : pickD1Binding(e);
  } catch (err) {
    d1 = null;
  }
  if (d1) {
    try {
      await ensureBackgroundBudgetTable(d1);
      await d1.prepare(RUN_UPSERT_SQL).bind(day, now).run();
      const row = await readBudgetRow(d1, day);
      if (row) {
        budget.runs = Number(row.runs) || 0;
        budget.paid_calls = Number(row.paid_calls) || 0;
      }
      budget.allowance = backgroundPaidAllowance(budget.runs, percent);
      budget.enforced = true;
    } catch (err) {
      budget.error = String((err && err.message) || err);
      budget.enforced = false;
    }
  } else {
    budget.error = "d1_unavailable";
  }

  try {
    // 只读加载模型库与冷却运行态（绝不写 KV）
    const kv = o.kv !== undefined ? o.kv : pickKvBinding(e);
    let models = o.models;
    if (!models) {
      const loadModels =
        (o.deps && o.deps.loadModels) ||
        (async (kvArg, envArg) => {
          const loaded = await loadLlmModels(kvArg, envArg, { readOnly: true });
          return (loaded && loaded.models) || loaded || [];
        });
      models = await loadModels(kv, e);
    }
    const modelList = Array.isArray(models)
      ? models
      : ((models && models.models) || []);
    let runtime = o.runtime;
    if (!runtime) {
      const readRuntime =
        (o.deps && o.deps.readRuntime) ||
        (async (kvArg, ids) => readModelRuntimeMap(kvArg, ids));
      runtime = kv
        ? await readRuntime(
            kv,
            modelList.map((m) => String((m && m.modelId) || "")).filter(Boolean)
          )
        : {};
    }
    const built = buildBackgroundQueue(modelList, { env: e, runtime, now });
    const freeMax =
      Number(o.freeMaxAttempts) > 0
        ? Math.floor(Number(o.freeMaxAttempts))
        : BACKGROUND_FREE_MAX_ATTEMPTS;
    const paidMax =
      Number(o.paidMaxAttempts) > 0
        ? Math.floor(Number(o.paidMaxAttempts))
        : BACKGROUND_PAID_MAX_ATTEMPTS;

    let lastError = "";
    const remainingMs = () => budgetMs - (Date.now() - startedAt);

    for (const model of built.freeCandidates.slice(0, freeMax)) {
      if (remainingMs() < 1000) break;
      const { attempt, text } = await attemptCandidate(ctx, model, "free");
      attempts.push(attempt);
      if (attempt.ok) {
        return {
          ok: true,
          text,
          modelId: model.modelId,
          via: "free",
          usedPaid: false,
          attempts,
          budget,
        };
      }
      lastError = attempt.error || "free_failed";
    }

    // 付费兜底：仅当 D1 记账可用且当日占比帽未用尽（原子抢占后才调用，失败也计数）
    if (built.paidCandidates.length) {
      if (!budget.enforced || !d1) {
        if (!budget.error) budget.error = "paid_disabled";
        lastError = lastError || "paid_disabled";
      } else {
        for (const model of built.paidCandidates.slice(0, paidMax)) {
          if (remainingMs() < 1000) break;
          budget.allowance = backgroundPaidAllowance(budget.runs, percent);
          if (budget.paid_calls >= budget.allowance) {
            lastError = "budget_cap";
            break;
          }
          let claimed = false;
          try {
            claimed = await claimPaidSlot(d1, day, percent, Date.now());
          } catch (err) {
            budget.error = String((err && err.message) || err);
            lastError = "budget_claim_failed";
            break;
          }
          if (!claimed) {
            budget.allowance = backgroundPaidAllowance(budget.runs, percent);
            lastError = "budget_cap";
            break;
          }
          budget.paid_calls += 1;
          const { attempt, text } = await attemptCandidate(ctx, model, "paid");
          attempts.push(attempt);
          if (attempt.ok) {
            return {
              ok: true,
              text,
              modelId: model.modelId,
              via: "paid",
              usedPaid: true,
              attempts,
              budget,
            };
          }
          lastError = attempt.error || "paid_failed";
        }
      }
    } else if (!lastError) {
      lastError = "no_candidate";
    }

    return {
      ok: false,
      error: lastError || "no_candidate",
      usedPaid: attempts.some((a) => a.via === "paid"),
      attempts,
      budget,
    };
  } catch (err) {
    return {
      ok: false,
      error: String((err && err.message) || err),
      usedPaid: attempts.some((a) => a.via === "paid"),
      attempts,
      budget,
    };
  }
}
