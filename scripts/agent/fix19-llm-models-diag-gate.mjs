import {
  buildEnvProbe,
  buildModelDiagRow,
  hasApiKeyEnv,
} from "../../agent/functions/lib/llm-models-diag-lib.js";

const env = {
  ALIYUN_MAAS_API_KEY: "sk-test",
  NVIDIA_KEY: "",
};
const models = [
  {
    id: "m1",
    tier: 2,
    order: 1,
    label: "qwen3.7-plus",
    modelId: "qwen3.7-plus",
    baseUrl: "https://ws-6uzq.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
    enabled: true,
  },
  {
    id: "m2",
    tier: 2,
    order: 2,
    label: "glm-5",
    modelId: "glm-5",
    baseUrl: "https://ws-6uzq.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
    apiKeyEnv: "https://wrong.example/key",
    enabled: true,
  },
];

const withdrawn = new Set(["glm-5"]);
const row1 = await buildModelDiagRow(env, models[0], withdrawn);
if (!row1.hasKey || row1.withdrawn || row1.baseUrlHost.indexOf("maas.aliyuncs.com") < 0) {
  throw new Error("row1 diag");
}
const row2 = await buildModelDiagRow(env, models[1], withdrawn);
if (row2.hasKey || !row2.apiKeyEnvMisconfigured || !row2.withdrawn) {
  throw new Error("row2 diag");
}

const probe = await buildEnvProbe(env, models);
if (!probe.ALIYUN_MAAS_API_KEY || probe.ALIYUN_MAAS_API_KEY.hasKey !== true) {
  throw new Error("envProbe ALIYUN");
}
if (Object.prototype.hasOwnProperty.call(probe, "https://wrong.example/key")) {
  throw new Error("envProbe must not include URL env names");
}
if (JSON.stringify(probe).includes("sk-test")) {
  throw new Error("envProbe leaked secret");
}

if (hasApiKeyEnv(env, "NVIDIA_KEY") !== false) {
  throw new Error("empty key is false");
}

console.log("fix19-llm-models-diag-gate: ok");