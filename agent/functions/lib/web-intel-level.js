/**
 * webIntelLevel：0 关闭 / 1 现网 / 2 官网回落后再一轮改写补搜（选项 B）
 */

export function resolveWebIntelLevel(settings) {
  if (!settings || typeof settings !== "object") return 2;
  const n = parseInt(settings.webIntelLevel, 10);
  if (n === 0 || n === 1) return n;
  return 2;
}

function planTextPool(message, plan) {
  const parts = [String(message || "").trim()];
  if (!plan || typeof plan !== "object") return parts.join(" ");
  if (plan.entity) parts.push(String(plan.entity));
  if (Array.isArray(plan.vendors)) {
    for (const v of plan.vendors) {
      if (v) parts.push(String(v));
    }
  }
  if (Array.isArray(plan.plans)) {
    for (const sub of plan.plans) {
      if (sub && sub.entity) parts.push(String(sub.entity));
    }
  }
  return parts.join(" ");
}

const NON_MODEL_STRONG_RE =
  /定价|价格|多少钱|计费|套餐|API\s*定价|官网|官方网站|首页|下载页|文档入口|API\s*文档|接口文档|SDK|申请试用|公司动态|招聘/i;

function hasNonModelStrongSignal(pool) {
  return NON_MODEL_STRONG_RE.test(pool);
}

function hasAiModelSkuOrCapabilitySignal(message) {
  const m = String(message || "");
  if (/\b[A-Za-z][\w-]*-[\w.]+\b/.test(m)) return true;
  if (/\b(Qwen|Ling|GLM|DeepSeek)\s+Max\b/i.test(m)) return true;
  if (/\d+\s*[BbMm]\b/.test(m)) return true;
  if (/\b(权重|checkpoint|开源权重|GGUF|safetensors)\b/i.test(m)) return true;
  if (/\b(模型卡|model\s*card)\b/i.test(m)) return true;
  if (/\b(arXiv|technical\s+report)\b/i.test(m)) return true;
  if (/论文/.test(m) && /\b(arXiv|模型|权重)\b/i.test(m)) return true;
  if (
    /(和|与|vs|对比|哪个更强)/i.test(m) &&
    (/\b[A-Za-z][\w-]*-[\w.]+\b/.test(m) || /\b(Qwen|Ling)\s+Max\b/i.test(m))
  ) {
    return true;
  }
  if (/编程能力|推理能力|多模态|benchmark/i.test(m)) {
    if (/\b[A-Za-z][\w-]*-[\w.]+\b/.test(m) || /\b(Qwen|Ling)\s+Max\b/i.test(m)) {
      return true;
    }
    if (/(和|与|vs|对比)/i.test(m)) return true;
  }
  return false;
}

/** 默认 non_model；plan.entity 厂商名单独不足以判定 ai_model */
export function isAiModelSupplementaryQuestion(message, plan) {
  const pool = planTextPool(message, plan);
  if (hasNonModelStrongSignal(pool)) return false;
  if (hasAiModelSkuOrCapabilitySignal(message)) return true;
  return false;
}

function collectBrandTokens(plan) {
  const out = [];
  if (plan && plan.entity) out.push(String(plan.entity).trim());
  if (plan && Array.isArray(plan.vendors)) {
    for (const v of plan.vendors) {
      if (v) out.push(String(v).trim());
    }
  }
  return [...new Set(out.filter(Boolean))];
}

/** 内部调用 isAiModelSupplementaryQuestion；禁止外部注入 kind */
export function buildWebIntelLevel2SupplementaryQuery(message, plan) {
  const msg = String(message || "").trim();
  const brands = collectBrandTokens(plan || {});
  const ai = isAiModelSupplementaryQuestion(message, plan || {});

  if (ai) {
    const parts = [...brands];
    const sku = msg.match(/\b[A-Za-z][\w-]*-[\w.]+\b/g);
    if (sku) parts.push(...sku);
    const maxHits = msg.match(/\b(Qwen|Ling)\s+Max\b/gi);
    if (maxHits) parts.push(...maxHits);
    if (/编程能力|benchmark/i.test(msg)) parts.push("编程能力", "benchmark");
    parts.push("Hugging Face", "模型卡");
    if (/论文|arXiv/i.test(msg)) parts.push("arXiv", "论文");
    const q = [...new Set(parts.map((s) => String(s).trim()).filter(Boolean))].join(" ");
    return q === msg ? q + " Hugging Face 模型卡" : q;
  }

  const parts = [...brands];
  if (/定价|价格|计费|套餐/i.test(msg)) parts.push("API", "定价");
  if (/官网/i.test(msg)) parts.push("官网", "官方网站");
  if (/\bAPI\b/i.test(msg)) parts.push("API", "接口");
  parts.push("产品");
  let q = [...new Set(parts.map((s) => String(s).trim()).filter(Boolean))].join(" ");
  if (q === msg) q = q + " 官网 产品";
  return q;
}

export { decideWebIntelNextStep, DECIDE_TIMEOUT_MS } from "./web-intel-level-decide.js";
