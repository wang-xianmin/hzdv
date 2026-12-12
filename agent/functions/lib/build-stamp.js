/**
 * FIX11：失败文案构建标记（与 VPS git rev-parse --short HEAD 对齐；可用 env 覆盖）。
 */

export const SRV_BUILD_STAMP_DEFAULT = "664511d";

/** GET /api/llm-session 等自证用 */
export function publicBuildStamp(env) {
  return resolveSrvBuildStamp(env);
}

export function resolveSrvBuildStamp(env) {
  const fromEnv =
    env &&
    (String(env.HZDV_SRV_BUILD || "").trim() ||
      String(env.LLM_SRV_BUILD || "").trim());
  return fromEnv || SRV_BUILD_STAMP_DEFAULT;
}

/** 在失败 error 文本尾部追加 [srv:<短commit>]，避免重复追加 */
export function appendSrvBuildMark(errorText, env) {
  const base = String(errorText || "").trim() || "error";
  const stamp = resolveSrvBuildStamp(env);
  const tag = "[srv:" + stamp + "]";
  if (base.indexOf(tag) >= 0 || /\[srv:[^\]]+\]/.test(base)) {
    return base;
  }
  return base + " " + tag;
}