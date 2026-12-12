import { appendPhasedWebSummarizeFallbacks } from "./phased-web-queue.js";

function mockRegistry(env, models, tierOrder) {
  const enabled = (models || []).filter((m) => m && m.enabled !== false);
  const out = [];
  const tiers = Array.isArray(tierOrder) ? tierOrder : [];
  for (const tier of tiers) {
    const list = enabled
      .filter((m) => m.tier === tier)
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    for (const m of list) {
      if (!m.modelId || !m.baseUrl) continue;
      if (!String(env[m.apiKeyEnv] || "").trim()) continue;
      out.push({ target: m, via: "auto→tier" + tier });
    }
  }
  return out;
}

const models = [
  {
    tier: 1,
    order: 1,
    enabled: true,
    modelId: "t1a",
    label: "T1-A",
    apiKeyEnv: "K1",
    baseUrl: "https://llm.example/v1",
  },
  {
    tier: 1,
    order: 2,
    enabled: true,
    modelId: "t1b",
    label: "T1-B",
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
    baseUrl: "https://llm.example/v1",
  },
  {
    tier: 1,
    order: 3,
    enabled: true,
    modelId: "t1c",
    label: "T1-C",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    baseUrl: "https://llm.example/v1",
  },
  {
    tier: 2,
    order: 1,
    enabled: true,
    modelId: "nemotron-free",
    label: "Nemotron",
    apiKeyEnv: "NVIDIA_KEY",
    baseUrl: "https://integrate.api.nvidia.com/v1",
  },
  {
    tier: 2,
    order: 2,
    enabled: true,
    modelId: "tier2-b",
    label: "T2-B",
    apiKeyEnv: "NVIDIA_KEY",
    baseUrl: "https://integrate.api.nvidia.com/v1",
  },
];

// 用例 1：tier1#2/#3 密钥缺失 → 队列空 → 回落 tier2（nemotron）
const envNoT1Keys = { NVIDIA_KEY: "nv-key" };
const case1 = appendPhasedWebSummarizeFallbacks({
  queue: [],
  routeTier: 1,
  env: envNoT1Keys,
  models,
  preferVision: false,
  uiLang: "zh",
  registryCandidates: mockRegistry,
});
if (!case1.queue.length) {
  throw new Error("case1: queue should include tier2 fallback");
}
if (case1.queue[0].target.modelId !== "nemotron-free") {
  throw new Error("case1: expected nemotron first");
}
if (!case1.notes.some((n) => /回落/.test(n))) {
  throw new Error("case1: missing fallback note");
}

// 用例 2：tier1 有一项可用 → 其后追加最多 2 个 tier2 兜底
const envT1Ok = { K1: "k1", NVIDIA_KEY: "nv-key" };
const tier1Only = [
  {
    target: models[0],
    via: "auto→tier1#2",
  },
];
const case2 = appendPhasedWebSummarizeFallbacks({
  queue: tier1Only,
  routeTier: 1,
  env: envT1Ok,
  models,
  preferVision: false,
  uiLang: "zh",
  registryCandidates: mockRegistry,
});
if (case2.queue.length < 2) {
  throw new Error("case2: expected tier2 safety append");
}
if (case2.queue[0].via !== "auto→tier1#2") {
  throw new Error("case2: tier1 head preserved");
}
if (!case2.notes.some((n) => /兜底/.test(n))) {
  throw new Error("case2: missing safety note");
}

console.log("fix16-phased-web-queue-gate: ok cases=" + case1.queue.length + "+" + case2.queue.length);