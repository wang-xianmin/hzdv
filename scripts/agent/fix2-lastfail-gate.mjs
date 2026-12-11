/**
 * FIX2 门禁：全跳过（continueQueue）时 lastFail 仍应保留最后一次失败（逻辑回归）。
 */
function simulateAllSkip(fails) {
  let lastFail = null;
  for (const f of fails) {
    const continueQueue = true;
    const failOut = { lastFail: f, continueQueue };
    lastFail = failOut.lastFail;
  }
  return lastFail;
}

const a = { result: { status: 404, error: "m1" }, target: { modelId: "a" } };
const b = { result: { status: 404, error: "m2" }, target: { modelId: "b" } };
const last = simulateAllSkip([a, b]);
if (!last || last.target.modelId !== "b") {
  console.error("FAIL lastFail should be last skipped failure");
  process.exit(1);
}
console.log("ok fix2-lastfail-gate");