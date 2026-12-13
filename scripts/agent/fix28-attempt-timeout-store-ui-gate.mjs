import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeModel } from "../../agent/functions/lib/llm-models-store.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../..");

const base = {
  id: "abc123",
  label: "Test",
  modelId: "m1",
  baseUrl: "https://api.example.com/v1",
  apiKeyEnv: "API_KEY",
  tier: 2,
  order: 0,
};

const ok = normalizeModel({ ...base, attemptTimeoutMs: 25000 });
if (ok.attemptTimeoutMs !== 25000) {
  throw new Error("25000 round-trip got " + ok.attemptTimeoutMs);
}

const snake = normalizeModel({ ...base, attempt_timeout_ms: 30000 });
if (snake.attemptTimeoutMs !== 30000) {
  throw new Error("snake 30000 got " + snake.attemptTimeoutMs);
}

const badHigh = normalizeModel({ ...base, attemptTimeoutMs: 99999 });
if (Object.prototype.hasOwnProperty.call(badHigh, "attemptTimeoutMs")) {
  throw new Error("99999 should be discarded");
}

const badStr = normalizeModel({ ...base, attemptTimeoutMs: "abc" });
if (Object.prototype.hasOwnProperty.call(badStr, "attemptTimeoutMs")) {
  throw new Error("abc should be discarded");
}

const ui = readFileSync(join(repoRoot, "agent/public/ai-assist-models.js"), "utf8");
if (!ui.includes('data-f="attemptTimeoutMs"')) {
  throw new Error("UI missing attemptTimeoutMs input");
}
if (
  !ui.includes("单次超时 ms（空=自动，5–40s）") ||
  !ui.includes("Per-attempt timeout ms (empty=auto, 5–40s)")
) {
  throw new Error("i18n labels missing");
}

console.log("fix28-attempt-timeout-store-ui-gate: ok");