/**
 * FIX1 门禁：200+error 防误伤（须与正文并存时不判 business）
 * 运行：cd agent/functions/lib && node openai-compat-fix1-gate.mjs
 */
import {
  businessErrorFromHttp200Body,
  extractAssistantText,
  detectReasoningOnly,
} from "./openai-compat.js";

function ok(name, cond) {
  if (!cond) {
    console.error("FAIL", name);
    process.exit(1);
  }
  console.log("ok", name);
}

const bizOnly = { error: { message: "list is not iterable" } };
ok("business-empty", !!businessErrorFromHttp200Body(bizOnly));

const both = {
  error: { message: "ignored sidecar" },
  choices: [{ message: { content: "hello" } }],
};
ok("business-with-content", !businessErrorFromHttp200Body(both));
ok("extract-text", extractAssistantText(both) === "hello");

const reasoningOnly = {
  choices: [{ message: { content: null, reasoning_content: "think" } }],
};
ok("reasoning-only", detectReasoningOnly(reasoningOnly));

console.log("FIX1 gate passed");