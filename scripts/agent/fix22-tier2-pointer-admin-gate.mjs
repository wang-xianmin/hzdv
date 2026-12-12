import {
  isTier2ModelInLibrary,
  TIER2_PREF_KV_KEY,
  TIER2_WITHDRAWN_TTL_SEC,
  setTier2PointerManual,
  resetTier2PointerManual,
  readTier2PointerDiag,
} from "./tier2-preference.js";

const models = [
  { tier: 2, modelId: "nemotron-free", enabled: true },
  { tier: 2, modelId: "qwen3.7-plus", enabled: true },
  { tier: 1, modelId: "t1", enabled: true },
];

if (isTier2ModelInLibrary(models, "qwen3.7-plus") !== true) {
  throw new Error("tier2 exists");
}
if (isTier2ModelInLibrary(models, "t1") !== false) {
  throw new Error("tier1 rejected");
}
if (isTier2ModelInLibrary(models, "missing") !== false) {
  throw new Error("missing rejected");
}

const store = new Map();
const kv = {
  async get(k) {
    return store.get(k) || null;
  },
  async put(k, v, opts) {
    store.set(k, v);
    if (!opts || opts.expirationTtl !== TIER2_WITHDRAWN_TTL_SEC) {
      throw new Error("ttl must be 24h");
    }
  },
  async delete(k) {
    store.delete(k);
  },
};

const set = await setTier2PointerManual(kv, "qwen3.7-plus");
if (!set.ok) throw new Error("set failed");

const raw = store.get(TIER2_PREF_KV_KEY);
const obj = JSON.parse(raw);
if (obj.modelId !== "qwen3.7-plus" || obj.reason !== "manual:admin") {
  throw new Error("payload");
}

const diag = await readTier2PointerDiag(kv);
if (diag.modelId !== "qwen3.7-plus") {
  throw new Error("diag after set");
}

const reset = await resetTier2PointerManual(kv);
if (!reset.ok) throw new Error("reset failed");
if (store.has(TIER2_PREF_KV_KEY)) throw new Error("key should be gone");

const empty = await readTier2PointerDiag(kv);
if (empty.modelId) throw new Error("diag after reset");

console.log("fix22-tier2-pointer-admin-gate: ok");