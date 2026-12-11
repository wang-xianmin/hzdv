/**
 * reasoning.effort 值域归一 + 上游请求体构造（单点，禁止各处各拼 JSON 字面量）
 *
 * 【语义钉·空 ≠ none】
 *   ""     = 空 = 「不传」⇒ 上游用其默认推理档位；请求体里【不出现】reasoning 键
 *   "none" = 显式关闭推理 ⇒ 请求体里出现 { reasoning: { effort: "none" } }
 *
 * 【FIX4·按真实上游能力发 reasoning】
 *   判断用 effectiveBaseUrl（proxy 时传 upstreamBaseUrl，勿用代理地址误杀）。
 *   Google generativelanguage / 原生 generative googleapis 默认不发 reasoning 键；
 *   OpenRouter / 其它 OpenAI 兼容端仍按行级 effort 注入。
 *
 * 零依赖（不 import openai-compat / llm-models-store）⇒ 无环。
 */

/** 合法值域白名单（OpenRouter 形 reasoning.effort） */
export const EFFORT_VALUES = ["none", "low", "high", "max"];

export function normalizeEffort(raw) {
  const v =
    typeof raw === "string" ? raw : String((raw && raw.effort) || "");
  const s = v.trim().toLowerCase();
  return EFFORT_VALUES.indexOf(s) >= 0 ? s : "";
}

function hostFromBaseUrl(baseUrl) {
  try {
    const u = String(baseUrl || "").trim();
    if (!u) return "";
    return new URL(u).host.toLowerCase();
  } catch (e) {
    const m = String(baseUrl || "")
      .replace(/^https?:\/\//i, "")
      .split("/")[0];
    return String(m || "").toLowerCase();
  }
}

/**
 * 该行上游是否接受 OpenAI 形 `reasoning.effort` 字段。
 * @param {string} effectiveBaseUrl 真实上游 base（proxy 链路用 target.baseUrl）
 */
export function supportsReasoningEffortField(effectiveBaseUrl) {
  const host = hostFromBaseUrl(effectiveBaseUrl);
  const raw = String(effectiveBaseUrl || "").toLowerCase();
  if (!host && !raw) return true;
  if (host === "generativelanguage.googleapis.com") return false;
  if (/generativelanguage\.googleapis\.com/.test(raw)) return false;
  // 原生 Gemini REST（非 OpenAI 兼容层）；OpenRouter 等即便模型 id 含 google 仍发 reasoning
  if (host.endsWith(".googleapis.com") && raw.indexOf("generativelanguage") >= 0) {
    return false;
  }
  return true;
}

/**
 * @param {object} target 模型库行
 * @param {{ baseUrl?: string, upstreamBaseUrl?: string }} [route] proxy 时 upstreamBaseUrl=真上游
 */
export function effortBody(target, route) {
  const v = normalizeEffort(target);
  if (!v) return null;
  const effective =
    (route && route.upstreamBaseUrl) ||
    (route && route.baseUrl) ||
    (target && target.baseUrl) ||
    "";
  if (!supportsReasoningEffortField(effective)) return null;
  return { reasoning: { effort: v } };
}