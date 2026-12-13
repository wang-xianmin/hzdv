import { sanitizeIncoming } from "../../functions/api/user-settings.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(sanitizeIncoming({ plannerEnabled: 0 }).plannerEnabled === 0);
assert(sanitizeIncoming({ plannerEnabled: 2 }).plannerEnabled === 1);
assert(sanitizeIncoming({ catalogDirectScore: -1 }).catalogDirectScore === 0);
assert(sanitizeIncoming({ catalogDirectScore: 1.5 }).catalogDirectScore === 1);
assert(sanitizeIncoming({ catalogDirectScore: "x" }).catalogDirectScore === 0.55);
assert(
  Math.abs(
    sanitizeIncoming({ catalogDirectScore: 0.55 }).catalogDirectScore - 0.55
  ) < 1e-9
);

console.log("test_system_settings_keys.mjs OK");