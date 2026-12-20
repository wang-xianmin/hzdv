import assert from "node:assert/strict";
import {
  MODEL_CONFIG_FIX_ID,
  repairKnownModelConfigs,
  loadLlmModels,
  saveLlmModels,
  LLM_MODELS_KV_KEY,
} from "../../agent/functions/lib/llm-models-store.js";

const CAPS = { text: true, vision: false, video: false, ocr: false };
const ALIYUN_WS = "https://ws-6uzq275vpl27mgt5.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";

function baseModels() {
  return [
    {
      id: "m-minimax",
      label: "MiniMax-M3.1-Flash",
      modelId: "minimax-m3.1-flash",
      baseUrl: "https://api.minimax.cn/v1",
      apiKeyEnv: "ALIYUN_MAAS_API_KEY",
      tier: 2,
      order: 0,
      enabled: true,
      caps: { ...CAPS },
      notes: "keep-note",
      effort: "",
    },
    {
      id: "m-vl235",
      label: "Qwen3 VL 235B Thinking",
      modelId: "qwen3-vl-235b-a22b-thinking",
      baseUrl: ALIYUN_WS,
      apiKeyEnv: "ALIYUN_MAAS_API_KEY",
      tier: 3,
      order: 0,
      enabled: true,
      caps: { ...CAPS },
      notes: "",
      effort: "",
    },
    {
      id: "m-vl32",
      label: "Qwen3 VL 32B Thinking",
      modelId: "qwen3-vl-32b-thinking",
      baseUrl: ALIYUN_WS,
      apiKeyEnv: "ALIYUN_MAAS_API_KEY",
      tier: 3,
      order: 1,
      enabled: true,
      caps: { ...CAPS },
      notes: "",
      effort: "",
    },
    {
      id: "m-pro",
      label: "DeepSeek V4 Pro",
      modelId: "deepseek-v4-pro",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      tier: 2,
      order: 1,
      enabled: true,
      caps: { ...CAPS },
      notes: "pro-note",
      effort: "low",
    },
    {
      id: "m-dsflash",
      label: "deepseek-flash",
      modelId: "deepseek-flash",
      baseUrl: "https://api.deepseek.com/v1",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      tier: 2,
      order: 2,
      enabled: true,
      caps: { ...CAPS },
      notes: "",
      effort: "",
    },
    {
      id: "m-t1",
      label: "Qwen/Qwen2.5-7B-Instruct",
      modelId: "Qwen/Qwen2.5-7B-Instruct",
      baseUrl: "https://api.siliconflow.cn/v1",
      apiKeyEnv: "SILICONFLOW_API_KEY",
      tier: 1,
      order: 0,
      enabled: true,
      caps: { ...CAPS },
      notes: "",
      effort: "",
    },
  ];
}

const ENV_NO_MINIMAX = {
  SILICONFLOW_API_KEY: "x",
  ALIYUN_MAAS_API_KEY: "x",
  DEEPSEEK_API_KEY: "x",
};
const ENV_WITH_MINIMAX = { ...ENV_NO_MINIMAX, MINIMAX_API_KEY: "x" };

class MockKv {
  constructor(payload) {
    this.store = JSON.stringify(payload);
    this.puts = 0;
    this.lastPayload = null;
  }
  async get(key) {
    assert.equal(key, LLM_MODELS_KV_KEY);
    return this.store;
  }
  async put(key, value) {
    assert.equal(key, LLM_MODELS_KV_KEY);
    this.puts += 1;
    this.store = String(value);
    this.lastPayload = JSON.parse(this.store);
  }
}

const byId = (models, modelId) => models.find((m) => m.modelId === modelId);

// ---------- 纯函数 repairKnownModelConfigs ----------
{
  const input = baseModels();
  const snapshot = JSON.stringify(input);
  const r = repairKnownModelConfigs(input, {});
  assert.equal(r.changed, true);
  assert.equal(JSON.stringify(input), snapshot, "纯函数不得修改入参");
  assert.equal(byId(r.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(
    byId(r.models, "minimax-m3.1-flash").apiKeyEnv,
    "ALIYUN_MAAS_API_KEY"
  );
  assert.equal(byId(r.models, "minimax-m3.1-flash").notes, "keep-note");
  assert.equal(byId(r.models, "qwen3-vl-235b-a22b-thinking").enabled, false);
  assert.equal(byId(r.models, "qwen3-vl-32b-thinking").enabled, false);
  assert.deepEqual(byId(r.models, "deepseek-v4-pro"), byId(input, "deepseek-v4-pro"));
  assert.deepEqual(byId(r.models, "deepseek-flash"), byId(input, "deepseek-flash"));

  const withKey = repairKnownModelConfigs(baseModels(), { MINIMAX_API_KEY: "x" });
  assert.equal(withKey.changed, true);
  assert.equal(byId(withKey.models, "minimax-m3.1-flash").enabled, true);
  assert.equal(byId(withKey.models, "minimax-m3.1-flash").apiKeyEnv, "MINIMAX_API_KEY");
  assert.equal(byId(withKey.models, "qwen3-vl-235b-a22b-thinking").enabled, false);

  const alreadyFixed = baseModels().map((m) =>
    m.modelId === "minimax-m3.1-flash" ? { ...m, enabled: false } : m
  );
  const noChange = repairKnownModelConfigs(
    alreadyFixed.filter((m) => m.tier !== 3),
    {}
  );
  assert.equal(noChange.changed, false);
}

// ---------- readOnly 加载：内存修复、KV put 0 次 ----------
{
  const kv = new MockKv({ models: baseModels(), t1m: true, updatedAt: 111 });
  const loaded = await loadLlmModels(kv, ENV_NO_MINIMAX, { readOnly: true });
  assert.equal(byId(loaded.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(byId(loaded.models, "qwen3-vl-235b-a22b-thinking").enabled, false);
  assert.equal(byId(loaded.models, "qwen3-vl-32b-thinking").enabled, false);
  assert.equal(byId(loaded.models, "deepseek-v4-pro").enabled, true);
  assert.equal(byId(loaded.models, "deepseek-v4-pro").effort, "low");
  assert.equal(kv.puts, 0);
}

// ---------- 非 readOnly：写回 1 次、cfgFix/t1m 保留、幂等 ----------
{
  const kv = new MockKv({ models: baseModels(), t1m: true, updatedAt: 111 });
  const loaded = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 1);
  assert.equal(kv.lastPayload.cfgFix, MODEL_CONFIG_FIX_ID);
  assert.equal(kv.lastPayload.t1m, true);
  assert.ok(kv.lastPayload.updatedAt > 111);
  assert.equal(byId(loaded.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(byId(kv.lastPayload.models, "deepseek-v4-pro").enabled, true);

  const again = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 1, "第二次加载不得重复写 KV");
  assert.equal(byId(again.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(byId(again.models, "deepseek-v4-pro").enabled, true);
}

// ---------- 有 MINIMAX_API_KEY：切 apiKeyEnv 保留启用，qwen3-vl 仍禁用 ----------
{
  const kv = new MockKv({ models: baseModels(), t1m: true, updatedAt: 111 });
  const loaded = await loadLlmModels(kv, ENV_WITH_MINIMAX);
  const minimax = byId(loaded.models, "minimax-m3.1-flash");
  assert.equal(minimax.enabled, true);
  assert.equal(minimax.apiKeyEnv, "MINIMAX_API_KEY");
  assert.equal(byId(loaded.models, "qwen3-vl-235b-a22b-thinking").enabled, false);
  assert.equal(byId(loaded.models, "qwen3-vl-32b-thinking").enabled, false);
  assert.equal(kv.puts, 1);
  assert.equal(kv.lastPayload.cfgFix, MODEL_CONFIG_FIX_ID);
}

// ---------- cfgFix 已是当前 ID 且用户手动重新启用：不再次禁用 ----------
{
  const manual = baseModels().map((m) =>
    m.modelId === "minimax-m3.1-flash" ? { ...m, enabled: true } : m
  );
  const kv = new MockKv({
    models: manual,
    t1m: true,
    cfgFix: MODEL_CONFIG_FIX_ID,
    updatedAt: 111,
  });
  const loaded = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(byId(loaded.models, "minimax-m3.1-flash").enabled, true);
  assert.equal(kv.puts, 0);
}

// ---------- 无坏行时不写 KV ----------
{
  const clean = baseModels().filter(
    (m) => m.tier === 1 || m.modelId === "deepseek-v4-pro"
  );
  const kv = new MockKv({ models: clean, t1m: true, updatedAt: 111 });
  const loaded = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 0);
  assert.equal(byId(loaded.models, "deepseek-v4-pro").enabled, true);
}

// ---------- t1m 老库迁移与 cfgFix 同轮触发：两者都生效且只写一次 ----------
{
  const oldModels = baseModels().filter((m) => m.tier !== 1);
  const kv = new MockKv({ models: oldModels, updatedAt: 111 });
  const loaded = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 1);
  assert.equal(kv.lastPayload.t1m, true);
  assert.equal(kv.lastPayload.cfgFix, MODEL_CONFIG_FIX_ID);
  assert.ok(loaded.models.some((m) => m.tier === 1), "tier1 已补入");
  assert.equal(byId(loaded.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(byId(loaded.models, "qwen3-vl-235b-a22b-thinking").enabled, false);
  assert.equal(byId(loaded.models, "deepseek-v4-pro").enabled, true);

  await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 1, "合并迁移后不得重复写");
}

// ---------- host 精确匹配边界：伪造域名/路径不命中、大写合法 host 命中 ----------
{
  const vlRow = (baseUrl) => ({
    id: "m-vl235",
    label: "Qwen3 VL 235B Thinking",
    modelId: "qwen3-vl-235b-a22b-thinking",
    baseUrl,
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
    tier: 3,
    order: 0,
    enabled: true,
    caps: { ...CAPS },
    notes: "",
    effort: "",
  });
  const vlCases = [
    ["https://api.aliyuncs.com.evil.com/v1", false],
    ["https://notaliyuncs.com/v1", false],
    ["https://example.com/aliyuncs.com/v1", false],
    ["https://WS-XXX.CN-BEIJING.MAAS.ALIYUNCS.COM/compatible-mode/v1", true],
    ["https://aliyuncs.com/v1", true],
    ["https://ws-xxx.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", true],
  ];
  for (const [baseUrl, hit] of vlCases) {
    const r = repairKnownModelConfigs([vlRow(baseUrl)], {});
    assert.equal(r.changed, hit, `qwen-vl host ${baseUrl} hit=${hit}`);
    assert.equal(r.models[0].enabled, !hit);
  }

  const minimaxRow = (baseUrl) => ({
    id: "m-minimax",
    label: "MiniMax-M3.1-Flash",
    modelId: "minimax-m3.1-flash",
    baseUrl,
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
    tier: 2,
    order: 0,
    enabled: true,
    caps: { ...CAPS },
    notes: "",
    effort: "",
  });
  const minimaxCases = [
    ["https://api.minimax.cn.evil.com/v1", false],
    ["https://example.com/api.minimax.cn/v1", false],
    ["https://API.MINIMAX.CN/v1", true],
    ["https://api.minimaxi.com/v1", true],
  ];
  for (const [baseUrl, hit] of minimaxCases) {
    const r = repairKnownModelConfigs([minimaxRow(baseUrl)], {});
    assert.equal(r.changed, hit, `minimax host ${baseUrl} hit=${hit}`);
    assert.equal(r.models[0].enabled, !hit);
  }
}

// ---------- 保存链：迁移 → load → 手动重启用 → saveLlmModels → 再 load 不被覆盖 ----------
{
  const kv = new MockKv({ models: baseModels(), t1m: true, updatedAt: 111 });
  const migrated = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(byId(migrated.models, "minimax-m3.1-flash").enabled, false);
  assert.equal(kv.puts, 1);

  // 管理员手动重新启用坏行后经管理端保存：cfgFix 标记不得丢失
  const manual = migrated.models.map((m) =>
    m.modelId === "minimax-m3.1-flash" ||
    m.modelId === "qwen3-vl-235b-a22b-thinking"
      ? { ...m, enabled: true }
      : m
  );
  const saved = await saveLlmModels(kv, manual);
  assert.equal(saved.cfgFix, MODEL_CONFIG_FIX_ID);
  assert.equal(saved.t1m, true);
  assert.equal(kv.puts, 2);
  assert.equal(JSON.parse(kv.store).cfgFix, MODEL_CONFIG_FIX_ID);

  const reloaded = await loadLlmModels(kv, ENV_NO_MINIMAX);
  assert.equal(kv.puts, 2, "保存后再次 load 不得重复写 KV");
  assert.equal(byId(reloaded.models, "minimax-m3.1-flash").enabled, true);
  assert.equal(byId(reloaded.models, "qwen3-vl-235b-a22b-thinking").enabled, true);
  assert.equal(byId(reloaded.models, "deepseek-v4-pro").enabled, true);
}

console.log("test_model_config_fix.mjs ok");
