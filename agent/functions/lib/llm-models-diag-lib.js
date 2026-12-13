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

/** FIX26：密钥 SHA-256 前 8 hex（不回显原文；空值 ⇒ ''） */
export async function sha256Fingerprint8(text) {
  const s = String(text || "");
  if (!s) return "";
  const subtle =
    typeof globalThis !== "undefined" &&
    globalThis.crypto &&
    globalThis.crypto.subtle;
  if (subtle && typeof subtle.digest === "function") {
    const buf = await subtle.digest("SHA-256", new TextEncoder().encode(s));
    const arr = new Uint8Array(buf);
    let hex = "";
    for (let i = 0; i < arr.length; i++) {
      hex += arr[i].toString(16).padStart(2, "0");
    }
    return hex.slice(0, 8);
  }
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(s).digest("hex").slice(0, 8);
}

export async function keyFingerprintForEnvName(env, apiKeyEnv) {
  const name = apiKeyEnvName(apiKeyEnv);
  if (!name || apiKeyEnvLooksLikeUrl(name)) return "";
  const raw = String(resolveApiKey(env, name) || "");
  if (!raw.trim()) return "";
  return sha256Fingerprint8(raw);
}

export async function buildEnvProbe(env, models) {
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
    const hasKey = hasApiKeyEnv(env, n);
    probe[n] = {
      hasKey,
      keyFingerprint: await keyFingerprintForEnvName(env, n),
    };
  }
  return probe;
}

export async function buildModelDiagRow(env, model, withdrawnSet) {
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
    keyFingerprint: await keyFingerprintForEnvName(env, envName),
    enabled: m.enabled !== false,
    withdrawn: !!withdrawn,
  };
}