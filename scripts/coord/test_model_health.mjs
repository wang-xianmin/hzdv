import assert from "node:assert/strict";
import {
  suggestedCooldownMs,
  isModelUnavailable,
} from "../../agent/functions/lib/model-health.js";

const now = Date.now();
const MS_15M = 15 * 60 * 1000;
const MS_24H = 24 * 60 * 60 * 1000;

const r404 = { status: 404, error: "model not found" };
assert.equal(isModelUnavailable(r404), true);
assert.equal(suggestedCooldownMs(r404, now), MS_24H);

assert.equal(
  suggestedCooldownMs({ status: 429, error: "rate limited" }, now),
  MS_15M
);

console.log("test_model_health.mjs OK");