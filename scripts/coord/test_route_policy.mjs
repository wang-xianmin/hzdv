import {
  isTrivialChat,
  decideRouteTier,
} from "../../agent/functions/lib/route-policy.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(isTrivialChat("你好", { historyLen: 0, ocrFloor: 0 }));
assert(isTrivialChat("好的", { historyLen: 0, ocrFloor: 0 }));
assert(!isTrivialChat("好的", { historyLen: 2, ocrFloor: 0 }));
assert(!isTrivialChat("保修多久", { historyLen: 0, ocrFloor: 0 }));
assert(!isTrivialChat("多少钱", { historyLen: 0, ocrFloor: 0 }));
assert(isTrivialChat("你好！", { historyLen: 0, ocrFloor: 0 }));
assert(isTrivialChat("HI", { historyLen: 0, ocrFloor: 0 }));

assert(decideRouteTier({ intentTier: 1, message: "保修多久", historyLen: 0 }).routeTier === 2);
assert(decideRouteTier({ intentTier: 1, message: "你好", historyLen: 0 }).routeTier === 1);
assert(
  decideRouteTier({ intentTier: 1, message: "好的", historyLen: 1 }).routeTier === 2
);
assert(decideRouteTier({ intentTier: 3, message: "x", historyLen: 0 }).routeTier === 3);
assert(decideRouteTier({ intentTier: 2, message: "x", historyLen: 0 }).routeTier === 2);
assert(
  decideRouteTier({ intentTier: 1, message: "你好", webUsed: true, historyLen: 0 })
    .routeTier >= 2
);
assert(
  decideRouteTier({ intentTier: 1, message: "你好", ocrFloor: 3, historyLen: 0 }).routeTier ===
    3
);

console.log("test_route_policy.mjs OK");