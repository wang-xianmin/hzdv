/**
 * Auto tier2 回合规划（P2）：解析、模型选择、plan→intent 映射。
 */

import {
  chatCompletions,
  extractAssistantText,
  resolveApiKey,
} from "./openai-compat.js";
import { pickModelQueue, POLICY_MODEL_IDS } from "./model-policy.js";
import {
  normalizeClientContext,
  clientContextPromptLine,
} from "./client-context.js";

export const PLAN_MAX_QUERY_LEN = 100;
const NEEDS = new Set(["catalog", "web", "chat"]);
const KINDS = new Set(["product", "solution", "case", "service"]);
const EFFORTS = new Set(["normal", "hard"]);

function hasControlChars(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function cleanStr(s, maxLen) {
  let t = String(s || "").trim();
  if (hasControlChars(t)) t = t.replace(/[\x00-\x1f\x7f]/g, "");
  if (maxLen && t.length > maxLen) t = t.slice(0, maxLen);
  return t;
}

export function buildPlanPrompt(opts) {
  const message = cleanStr(opts && opts.message, 2000);
  const history = Array.isArray(opts && opts.history) ? opts.history : [];
  const lines = [];
  for (let i = Math.max(0, history.length - 4); i < history.length; i++) {
    const row = history[i];
    if (!row) continue;
    const role = row.role === "assistant" ? "助手" : "用户";
    const t = cleanStr(row.content || row.text, 120);
    if (t) lines.push(role + "：" + t);
  }
  const histBlock = lines.length ? "【近期对话】\n" + lines.join("\n") + "\n" : "";
  const raw = (opts && opts.clientContext) || {};
  const cc = normalizeClientContext({
    timezone: raw.timezone,
    region: raw.region,
    locale: raw.locale,
    locale_region: raw.locale_region,
  });
  let ctxBlock = "";
  const cline = clientContextPromptLine(cc);
  if (cline) {
    ctxBlock = cline + "；当前时间=" + new Date().toISOString() + "\n";
  }
  return (
    "你是 HZDV Auto 规划器。根据用户消息输出**单行 JSON**（无 markdown），字段：\n" +
    'need: "catalog"|"web"|"chat"\n' +
    "queries: 2-3 个中文检索同义改写（仅 catalog；catalog 时必填，禁外网查询词）\n" +
    'kind: "product"|"solution"|"case"|"service"|null\n' +
    'effort: "normal"|"hard"（hard 仅多步/代码/长文）\n' +
    'reason: <=40 字中文说明（仅日志用）\n' +
    "规则：本站产品/方案/案例/服务/主展区→catalog；外部厂商/模型/产品/API/服务的对比、区别、哪个更适合/更好用、价格/额度/最新规格/新闻等需要外部事实→web；外部公司/平台/品牌/模型简介（是什么公司/做什么的/介绍一下 XX 公司）→web，不是 catalog；泛化追问『举2个例子/举个例子』沿用上文主题，非本站产品目录语境不得判 catalog（上文为外部模型/API/免费调用等→web）；纯通用常识/翻译/问候/无需外部事实→chat；模糊偏 catalog。\n" +
    "示例：『qwen3.8-flash 与 qwen3.8-omni-flash 的区别/哪个更适合编程』→ web。\n" +
    ctxBlock +
    histBlock +
    "【当前用户】\n" +
    message
  );
}

function stripTrailingCommasOutsideStrings(str) {
  const s = String(str);
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (j < s.length && (s[j] === "}" || s[j] === "]")) continue;
    }
    out += c;
  }
  return out;
}

function tryParsePlanJsonString(str) {
  try {
    return JSON.parse(str);
  } catch (e) {
    const fixed = stripTrailingCommasOutsideStrings(str);
    try {
      return JSON.parse(fixed);
    } catch (e2) {
      return null;
    }
  }
}

function extractJsonObject(text) {
  let s = String(text || "").trim();
  if (!s) return null;
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1].trim();
  const direct = tryParsePlanJsonString(s);
  if (direct && typeof direct === "object") return direct;
  const start = s.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) {
        const slice = s.slice(start, i + 1);
        const obj = tryParsePlanJsonString(slice);
        if (obj && typeof obj === "object") return obj;
        return null;
      }
    }
  }
  return null;
}

export function sanitizePlannerAttemptError(err) {
  let s = String(err || "unknown")
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (s.length > 24) s = s.slice(0, 24);
  return s || "unknown";
}


/** @returns {{ok:true, plan:object, reason:string}|{ok:false, error:string}} */
export function parsePlan(text) {
  const obj = extractJsonObject(text);
  if (!obj || typeof obj !== "object") {
    return { ok: false, error: "parse_failed" };
  }
  const need = cleanStr(obj.need, 16).toLowerCase();
  if (!NEEDS.has(need)) return { ok: false, error: "bad_need" };

  let kind = obj.kind == null || obj.kind === "" ? null : cleanStr(obj.kind, 16);
  if (kind !== null && !KINDS.has(kind)) return { ok: false, error: "bad_kind" };

  const effort = cleanStr(obj.effort || "normal", 16).toLowerCase();
  if (!EFFORTS.has(effort)) return { ok: false, error: "bad_effort" };

  const qin = Array.isArray(obj.queries) ? obj.queries : [];
  const queries = [];
  for (const q of qin) {
    const t = cleanStr(q, PLAN_MAX_QUERY_LEN);
    if (t) queries.push(t);
  }
  if (need === "catalog") {
    if (queries.length < 2 || queries.length > 3) {
      return { ok: false, error: "bad_queries" };
    }
  } else if (queries.length > 0 && queries.length < 2) {
    return { ok: false, error: "bad_queries" };
  } else if (queries.length > 3) {
    return { ok: false, error: "bad_queries" };
  }

  const reason = cleanStr(obj.reason, 40);
  const plan = {
    need,
    queries: queries.slice(0, 3),
    kind,
    effort,
  };
  return { ok: true, plan, reason };
}

/** plan→intent 单点映射（S1 不含 P1 floor；routeTier 用 planRouteTier） */
export function mapPlanToIntent(plan) {
  const p = plan || {};
  const need = p.need || "chat";
  const hard = p.effort === "hard";
  const tier = hard ? 3 : 2;
  return {
    tier,
    catalog: need === "catalog",
    web: need === "web",
    latencyMs: 0,
    error: null,
    raw: "",
    via: "planner",
  };
}

export function planRouteTier(plan, floors) {
  const base = plan && plan.effort === "hard" ? 3 : 2;
  let t = base;
  const f = floors || {};
  if (f.webUsed && t < 2) t = 2;
  const ocr = Number(f.ocrFloor) || 0;
  if (ocr > t) t = ocr;
  return t;
}

const PLANNER_FREE_IDS = new Set(
  (POLICY_MODEL_IDS.free || []).map((id) => String(id).trim())
);

export function pickPlannerModels(env, models, runtime) {
  const enabled = (models || []).filter((m) => m && m.enabled !== false);
  const usable = (m) => {
    if (!m || m.tier == null) return false;
    if (!m.modelId || !m.baseUrl) return false;
    if (String(m.baseUrl).includes("{WorkspaceId}")) return false;
    return !!resolveApiKey(env, m.apiKeyEnv);
  };
  const candidates = enabled.filter((m) => m.tier === 2 && usable(m));
  const picked = pickModelQueue({
    models: candidates,
    task: "planner",
    now: Date.now(),
    runtime: runtime || {},
  });
  return (picked.queue || []).filter(
    (m) => !PLANNER_FREE_IDS.has(String(m.modelId || "").trim())
  );
}

export function pickPlannerModel(env, models, runtime) {
  const targets = pickPlannerModels(env, models, runtime);
  return targets.length ? targets[0] : null;
}
export function plannerEnabled(body) {
  const p =
    body &&
    (body.planner === 1 || body.planner === true || body.planner === "1");
  const ss = (body && (body.systemSettings || body.system_settings)) || {};
  const en =
    ss.plannerEnabled === 1 ||
    ss.plannerEnabled === true ||
    ss.plannerEnabled === "1";
  return !!(p && en);
}

export const PLANNER_ROLLOUT_DEFAULT_PERCENT = 5;

function parseRolloutPercent(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.trunc(n)));
}

/** env.PLANNER_CANARY_PERCENT > settings.plannerRolloutPercent > default 5; env 非法 → 0 */
export function resolvePlannerRolloutPercent(env, systemSettings) {
  const e = env || {};
  const ss = systemSettings || {};
  if (
    e.PLANNER_CANARY_PERCENT != null &&
    String(e.PLANNER_CANARY_PERCENT).trim() !== ""
  ) {
    const p = parseRolloutPercent(e.PLANNER_CANARY_PERCENT);
    return p === null ? 0 : p;
  }
  const fromSettings = parseRolloutPercent(ss.plannerRolloutPercent);
  if (fromSettings !== null) return fromSettings;
  return PLANNER_ROLLOUT_DEFAULT_PERCENT;
}

/** FNV-1a 32-bit → 0..9999 */
export function plannerCanaryBucket(key) {
  const s = String(key ?? "");
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 10000;
}

export function plannerCanarySelected({
  env,
  body,
  phone,
  message,
  systemSettings,
} = {}) {
  const p =
    body &&
    (body.planner === 1 || body.planner === true || body.planner === "1");
  if (!p) return false;
  const percent = resolvePlannerRolloutPercent(env, systemSettings);
  if (percent <= 0) return false;
  if (percent >= 100) return true;
  const key =
    String(phone || "") +
    "|" +
    String(body.message_id || body.conversation_id || "") +
    "|" +
    String(message || "");
  return plannerCanaryBucket(key) < percent * 100;
}


export async function callPlanner(env, model, prompt, timeoutMs) {
  const apiKey = resolveApiKey(env, model.apiKeyEnv);
  const result = await chatCompletions({
    baseUrl: model.baseUrl,
    apiKey,
    model: model.modelId,
    messages: [
      {
        role: "system",
        content: "只输出一行 JSON，符合用户消息中的 schema。",
      },
      { role: "user", content: prompt },
    ],
    temperature: 0,
    max_tokens: 480,
    timeoutMs: timeoutMs || 7000,
    upstreamBaseUrl: null,
    upstreamApiKey: null,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: result.error || "planner_failed",
      raw: "",
      latencyMs: result.latencyMs || 0,
    };
  }
  const raw = String(extractAssistantText(result.data) || "").trim();
  return { ok: true, raw, latencyMs: result.latencyMs || 0 };
}

export const FALLBACK_INTENT = {
  tier: 2,
  catalog: false,
  web: false,
  latencyMs: 0,
  error: null,
  raw: "",
  via: "fallback",
};
