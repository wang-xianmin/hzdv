/**
 * 模型库诊断（纯函数，无 KV）。
 */

import { resolveApiKey } from "./openai-compat.js";

export function baseUrlHostOnly(baseUrl) {
  try {
    const u = new URL(String(baseUrl || "").trim());
    return u.host || "";
  } catch (e) {
    return "";
  }
}

function apiKeyEnvName(raw) {
  return String(raw || "").trim();
}

function apiKeyEnvLooksLikeUrl(name) {
  return /^https?:\/\//i.test(name) || name.includes("://");
}

export function hasApiKeyEnv(env, apiKeyEnv) {
  const name = apiKeyEnvName(apiKeyEnv);
  if (!name) return false;
  if (apiKeyEnvLooksLikeUrl(name)) return false;
  return !!String(resolveApiKey(env, name) || "").trim();
}

export function buildEnvProbe(env, models) {
  const names = new Set();
  for (const m of models || []) {
    const name = apiKeyEnvName(m && m.apiKeyEnv);
    if (!name || apiKeyEnvLooksLikeUrl(name)) continue;
    names.add(name);
  }
  const probe = {};
  const sorted = Array.from(names).sort();
  for (let i = 0; i < sorted.length; i++) {
    const n = sorted[i];
    probe[n] = hasApiKeyEnv(env, n);
  }
  return probe;
}

export function buildModelDiagRow(env, model, withdrawnSet) {
  const m = model || {};
  const tier = Number(m.tier) || 0;
  const modelId = String(m.modelId || "").trim();
  const withdrawn =
    tier === 2 && modelId && withdrawnSet && withdrawnSet.has(modelId);
  const envName = apiKeyEnvName(m.apiKeyEnv);
  return {
    id: String(m.id || ""),
    tier,
    order: Number(m.order) || 0,
    label: String(m.label || "").slice(0, 120),
    modelId: modelId.slice(0, 120),
    baseUrlHost: baseUrlHostOnly(m.baseUrl),
    apiKeyEnv: envName.slice(0, 80),
    apiKeyEnvMisconfigured: envName ? apiKeyEnvLooksLikeUrl(envName) : false,
    hasKey: hasApiKeyEnv(env, envName),
    enabled: m.enabled !== false,
    withdrawn: !!withdrawn,
  };
}