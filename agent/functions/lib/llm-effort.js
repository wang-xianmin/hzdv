/**
 * reasoning.effort 值域归一 + 上游请求体构造（单点，禁止各处各拼 JSON 字面量）
 *
 * 【语义钉·空 ≠ none】
 *   ""     = 空 = 「不传」⇒ 上游用其默认推理档位；请求体里【不出现】reasoning 键
 *   "none" = 显式关闭推理 ⇒ 请求体里出现 { reasoning: { effort: "none" } }
 * 二者语义不同：空 ≠ none。UI 下拉首项即「不传（用上游默认）」。
 *
 * 【语义钉·禁按 baseUrl 域过滤】
 *   注入与否只看行级 target.effort（运维配置数据）。
 *   严禁按 baseUrl / upstreamBaseUrl / modelId / tier 做域判断：
 *   llm-proxy 模式下请求 baseUrl 会被换成代理地址（upstreamBaseUrl 才是真上游），
 *   任何「openrouter 才注入」的域白名单在代理链路上必误杀。
 *   误配上游若 400 拒未知字段 ⇒ UI 试通可见、清空即回退，爆炸半径 = 单行。
 *
 * 零依赖（不 import openai-compat / llm-models-store）⇒ 无环。
 */

/** 合法值域白名单（OpenRouter 形 reasoning.effort） */
export const EFFORT_VALUES = ["none", "low", "high", "max"];

/**
 * 归一化 reasoning.effort。
 *
 * 【输入契约·双形兼容】（Debugger 复审 0bffa222dc40 必改注记）
 *   - 整行：{ effort: "low", ... }   ← store 的 normalizeModel 用这个形态
 *   - 值形："low"                     ← 兼容字符串直传
 *   两条形态必须收敛到同一套语义。禁止出现「store 吃值 / helper 吃行」那种
 *   契约打架——那会让 effort 在第一环就被洗成 ""，字段链当场死亡
 *   （UI 保存即被白名单洗掉，四个调用点全部空转）。
 *
 * 白名单外一律归 ""（空 = 不传）；大小写不敏感（D1=A）；前后空白 trim。
 */
export function normalizeEffort(raw) {
  const v =
    typeof raw === "string" ? raw : String((raw && raw.effort) || "");
  const s = v.trim().toLowerCase();
  return EFFORT_VALUES.indexOf(s) >= 0 ? s : "";
}

/**
 * 由模型库行构造上游请求体片段。
 *   - 空（无 effort / 非法值）⇒ 返回 null ⇒ 调用点传 extraBody: null
 *     ⇒ openai-compat 的 ...(extraBody || {}) 不展开
 *     ⇒ 请求体【不出现】reasoning 键（deepEqual 断言口径）
 *   - 非空 ⇒ 返回 { reasoning: { effort: <v> } }
 */
export function effortBody(target) {
  const v = normalizeEffort(target);
  return v ? { reasoning: { effort: v } } : null;
}
