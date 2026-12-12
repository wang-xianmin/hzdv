import { assemblePhasedWebSummarizeQueue } from "./phased-web-queue.js";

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
    order: 2,
    enabled: true,
    modelId: "t1b",
    label: "T1-B",
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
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
];

const envTier2Only = { NVIDIA_KEY: "nv-key" };

// 用例 1：意图 tier2 + tier1 缺密钥 → 首个候选 tier2（nemotron），note 含意图说明
const case1 = assemblePhasedWebSummarizeQueue({
  routeTier: 2,
  env: envTier2Only,
  models,
  preferVision: false,
  uiLang: "zh",
  registryCandidates: mockRegistry,
});
if (!case1.queue.length || case1.queue[0].target.modelId !== "nemotron-free") {
  throw new Error("case1: expected nemotron as first tier2 candidate");
}
if (!case1.notes.some((n) => /意图第二梯队/.test(n))) {
  throw new Error("case1: missing intent tier2 note");
}

// 用例 2：意图 tier1（默认）→ FIX16：槽位空后回落 tier2
const case2 = assemblePhasedWebSummarizeQueue({
  routeTier: 1,
  env: envTier2Only,
  models,
  preferVision: false,
  uiLang: "zh",
  registryCandidates: mockRegistry,
  resolveApiKey: function (env, name) {
    return String((env && env[name]) || "").trim();
  },
});
if (!case2.queue.length || case2.queue[0].target.modelId !== "nemotron-free") {
  throw new Error("case2: FIX16 fallback expected nemotron");
}
if (!case2.notes.some((n) => /第一梯队第2/.test(n) || /回落/.test(n))) {
  throw new Error("case2: expected tier1 slot or fallback note");
}

console.log("fix17-phased-web-route-gate: ok");