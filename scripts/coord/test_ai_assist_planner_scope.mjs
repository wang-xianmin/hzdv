import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const src = readFileSync(join(root, "agent/public/ai-assist.js"), "utf8");

const start = src.indexOf("function runPlannerAutoFlow");
const end = src.indexOf("function clientContextFields", start);
assert(start >= 0 && end > start, "runPlannerAutoFlow block");
const body = src.slice(start, end);

assert(/streamChatWithUiFn/.test(body), "signature streamChatWithUiFn");
assert(/postJsonFn/.test(body), "signature postJsonFn");
assert(/mergeNotesFn/.test(body), "signature mergeNotesFn");
assert(!/return streamChatWithUi\s*\(/.test(body), "no direct streamChatWithUi");
assert(!/return postJson\s*\(/.test(body), "no direct postJson in flow");
assert(!/mergeNotes\s*\(/.test(body), "no direct mergeNotes in flow");
assert(!/clearThinkPulse\s*\(\)/.test(body), "no direct clearThinkPulse()");

const call = src.match(
  /return runPlannerAutoFlow\([\s\S]*?clearThinkPulse,[\s\S]*?streamChatWithUi,[\s\S]*?postJson,[\s\S]*?mergeNotes/
);
assert(call, "call site passes streamChatWithUi, postJson, mergeNotes");

assert(body.includes('plan.need === "catalog"'), "catalog path");
assert(body.includes('plan.need === "web"'), "web path");
assert(body.includes('plan_chat'), "chat path");

console.log("test_ai_assist_planner_scope.mjs OK");