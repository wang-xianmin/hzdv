import { createHash } from "node:crypto";
import {
  buildEnvProbe,
  buildModelDiagRow,
  sha256Fingerprint8,
} from "./llm-models-diag-lib.js";

const expectFp = (s) =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);

const secret = "sk-local-only";
const env = { ALIYUN_MAAS_API_KEY: secret, EMPTY_KEY: "   " };
const models = [
  {
    id: "m1",
    tier: 2,
    order: 1,
    label: "qwen3.7-plus",
    modelId: "qwen3.7-plus",
    baseUrl: "https://example.com/v1",
    apiKeyEnv: "ALIYUN_MAAS_API_KEY",
    enabled: true,
  },
];

const fp = await sha256Fingerprint8(secret);
if (fp !== expectFp(secret)) {
  throw new Error("sha256Fingerprint8 mismatch");
}
if ((await sha256Fingerprint8("")) !== "") {
  throw new Error("empty fingerprint");
}

const row = await buildModelDiagRow(env, models[0], new Set());
if (row.keyFingerprint !== expectFp(secret)) {
  throw new Error("row keyFingerprint");
}
if (JSON.stringify(row).includes(secret)) {
  throw new Error("row leaked secret");
}

const probe = await buildEnvProbe(env, models);
const aliyun = probe.ALIYUN_MAAS_API_KEY;
if (!aliyun || aliyun.hasKey !== true || aliyun.keyFingerprint !== expectFp(secret)) {
  throw new Error("probe aliyun fingerprint");
}
if (JSON.stringify(probe).includes(secret)) {
  throw new Error("probe leaked secret");
}

console.log("fix26-key-fingerprint-gate: ok fp=" + fp);