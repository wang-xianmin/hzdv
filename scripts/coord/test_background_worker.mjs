import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKGROUND_PAID_PERCENT_DEFAULT,
  BACKGROUND_PAID_PERCENT_MAX,
  BACKGROUND_PAID_PERCENT_MIN,
  resolveBackgroundPaidPercent,
  backgroundDayKey,
  backgroundPaidAllowance,
  buildBackgroundQueue,
  runBackgroundModelTask,
} from "../../functions/lib/background-worker.js";
import { POLICY_MODEL_IDS } from "../../agent/functions/lib/model-policy.js";
import { chatCompletions } from "../../agent/functions/lib/openai-compat.js";
import { judgeSame } from "../../functions/lib/qa-dedupe.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ---------- 纯函数：percent 解析 ----------
assert.equal(BACKGROUND_PAID_PERCENT_MIN, 3);
assert.equal(BACKGROUND_PAID_PERCENT_MAX, 5);
assert.equal(BACKGROUND_PAID_PERCENT_DEFAULT, 5);
assert.equal(resolveBackgroundPaidPercent({}, {}), 5);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: 3 }, {}), 3);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: "4" }, {}), 4);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: 10 }, {}), 5);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: 1 }, {}), 3);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: "abc" }, {}), 5);
assert.equal(resolveBackgroundPaidPercent({}, { backgroundBudgetPercent: 4 }), 4);
assert.equal(resolveBackgroundPaidPercent({ BACKGROUND_BUDGET_PERCENT: 3.5 }, {}), 3.5);

// ---------- 纯函数：Asia/Shanghai 日界 ----------
assert.equal(backgroundDayKey(Date.UTC(2026, 0, 1, 15, 59, 59)), "2026-01-01");
assert.equal(backgroundDayKey(Date.UTC(2026, 0, 1, 16, 0, 0)), "2026-01-02");
assert.equal(backgroundDayKey(Date.UTC(2026, 11, 15, 2, 0, 0)), "2026-12-15");

// ---------- 纯函数：付费额度 ----------
assert.equal(backgroundPaidAllowance(0, 5), 0);
assert.equal(backgroundPaidAllowance(19, 5), 0);
assert.equal(backgroundPaidAllowance(20, 5), 1);
assert.equal(backgroundPaidAllowance(40, 5), 2);
assert.equal(backgroundPaidAllowance(100, 3), 3);

// ---------- 队列构建：过滤 disabled / 冷却 / 无 key，先 free 后 paid ----------
const NOW = Date.UTC(2026, 11, 15, 2, 0, 0); // 上海周二 10:00，day=2026-12-15
const DAY = "2026-12-15";
const ENV = { FREE_KEY: "fk", PAID_KEY: "pk" };
const FREE1 = POLICY_MODEL_IDS.free[0];
const FREE2 = POLICY_MODEL_IDS.free[1];
const mk = (modelId, apiKeyEnv, extra) =>
  Object.assign(
    { modelId, baseUrl: "https://example.com/v1", apiKeyEnv, enabled: true },
    extra || {}
  );

const queueModels = [
  mk(FREE1, "FREE_KEY"),
  mk(FREE2, "FREE_KEY"),
  mk("deepseek-flash", "PAID_KEY"),
  mk("qwen3.8-flash", "MISSING_KEY"),
  mk("minimax-m3.1-flash", "PAID_KEY", { enabled: false }),
  mk("gemini-3-flash-preview", "PAID_KEY"),
];
const built = buildBackgroundQueue(queueModels, {
  env: ENV,
  runtime: { "gemini-3-flash-preview": { cooldown_until: NOW + 60000 } },
  now: NOW,
});
assert.deepEqual(
  built.freeCandidates.map((m) => m.modelId),
  [FREE1, FREE2]
);
assert.deepEqual(
  built.paidCandidates.map((m) => m.modelId),
  ["deepseek-flash"]
);
assert.deepEqual(
  built.queue.map((m) => m.modelId),
  [FREE1, FREE2, "deepseek-flash"]
);
assert.ok(built.excluded.some((e) => e.modelId === "minimax-m3.1-flash" && e.reason === "disabled"));
assert.ok(built.excluded.some((e) => e.modelId === "qwen3.8-flash" && e.reason === "no_key"));
assert.ok(
  built.excluded.some(
    (e) => e.modelId === "gemini-3-flash-preview" && e.reason === "cooldown_or_disabled"
  )
);

// ---------- Fake D1 / KV / chat ----------
class FakeD1 {
  constructor(preset) {
    this.rows = new Map();
    if (preset) this.rows.set(preset.day, { ...preset });
  }
  prepare(sql) {
    const self = this;
    const stmt = {
      args: [],
      bind(...a) {
        this.args = a;
        return this;
      },
      async run() {
        if (sql.includes("CREATE TABLE")) return { success: true, meta: { changes: 0 } };
        if (sql.startsWith("INSERT INTO agent_background_budget")) {
          const [day, now] = this.args;
          const row = self.rows.get(day) || { day, runs: 0, paid_calls: 0, updated_at: 0 };
          row.runs += 1;
          row.updated_at = now;
          self.rows.set(day, row);
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE agent_background_budget SET paid_calls")) {
          const [, day, percent] = this.args;
          const row = self.rows.get(day);
          const allowance = row ? Math.floor((row.runs * Number(percent)) / 100) : 0;
          if (row && row.paid_calls < allowance) {
            row.paid_calls += 1;
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        }
        throw new Error("FakeD1 unsupported run: " + sql.slice(0, 60));
      },
      async all() {
        if (sql.startsWith("SELECT runs, paid_calls FROM agent_background_budget")) {
          const row = self.rows.get(this.args[0]);
          return { results: row ? [{ ...row }] : [] };
        }
        throw new Error("FakeD1 unsupported all: " + sql.slice(0, 60));
      },
    };
    return stmt;
  }
  row(day) {
    const r = this.rows.get(day || DAY);
    return r ? { ...r } : null;
  }
}

function fakeKv() {
  const kv = {
    putCalls: 0,
    deleteCalls: 0,
    async get() {
      return null;
    },
    async put() {
      kv.putCalls += 1;
      throw new Error("kv_put_forbidden");
    },
    async delete() {
      kv.deleteCalls += 1;
      throw new Error("kv_delete_forbidden");
    },
  };
  return kv;
}

const okText = (text) => ({
  ok: true,
  latencyMs: 5,
  data: { choices: [{ message: { content: text } }] },
});
const FAIL = { ok: false, error: "upstream_500", latencyMs: 5 };
function makeChat(behavior, calls) {
  return async ({ model }) => {
    calls.push(model);
    const b = behavior[model];
    if (typeof b === "function") return b();
    return b || { ok: false, error: "no_mock", latencyMs: 1 };
  };
}
const workerModels = [
  mk(FREE1, "FREE_KEY"),
  mk(FREE2, "FREE_KEY"),
  mk("deepseek-flash", "PAID_KEY"),
];
async function runWorker({ d1, kv, behavior, extra }) {
  const calls = [];
  const res = await runBackgroundModelTask(ENV, {
    kv: kv || fakeKv(),
    d1,
    models: workerModels,
    runtime: {},
    now: NOW,
    messages: [{ role: "user", content: "hi" }],
    chatFn: makeChat(behavior, calls),
    ...(extra || {}),
  });
  return { res, calls };
}

// free 成功：不调 paid，runs=1、paid_calls=0、零 KV 写
{
  const kv = fakeKv();
  const d1 = new FakeD1();
  const { res, calls } = await runWorker({
    d1,
    kv,
    behavior: { [FREE1]: okText("hello") },
  });
  assert.equal(res.ok, true);
  assert.equal(res.text, "hello");
  assert.equal(res.via, "free");
  assert.equal(res.usedPaid, false);
  assert.deepEqual(calls, [FREE1]);
  assert.equal(res.budget.runs, 1);
  assert.equal(res.budget.paid_calls, 0);
  assert.equal(res.budget.allowance, 0);
  assert.equal(res.budget.enforced, true);
  assert.equal(res.budget.day, DAY);
  assert.equal(res.budget.percent, 5);
  assert.equal(kv.putCalls + kv.deleteCalls, 0);
}

// free 全失败且 runs=1：allowance=0，不调 paid
{
  const d1 = new FakeD1();
  const { res, calls } = await runWorker({
    d1,
    behavior: { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": okText("paid") },
  });
  assert.equal(res.ok, false);
  assert.deepEqual(calls, [FREE1, FREE2]);
  assert.equal(res.budget.runs, 1);
  assert.equal(res.budget.allowance, 0);
  assert.equal(res.budget.paid_calls, 0);
  assert.equal(res.attempts.length, 2);
}

// 预置 runs=19：本次 runs=20，allowance=1，允许 1 次 paid 且成功
{
  const d1 = new FakeD1({ day: DAY, runs: 19, paid_calls: 0, updated_at: 0 });
  const { res, calls } = await runWorker({
    d1,
    behavior: { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": okText("paid-ok") },
  });
  assert.equal(res.ok, true);
  assert.equal(res.via, "paid");
  assert.equal(res.usedPaid, true);
  assert.deepEqual(calls, [FREE1, FREE2, "deepseek-flash"]);
  assert.equal(res.budget.runs, 20);
  assert.equal(res.budget.allowance, 1);
  assert.equal(res.budget.paid_calls, 1);
  assert.equal(d1.row().paid_calls, 1);
}

// paid_calls 已用尽：再次运行不再 paid
{
  const d1 = new FakeD1({ day: DAY, runs: 20, paid_calls: 1, updated_at: 0 });
  const { res, calls } = await runWorker({
    d1,
    behavior: { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": okText("paid") },
  });
  assert.equal(res.ok, false);
  assert.equal(res.error, "budget_cap");
  assert.equal(res.usedPaid, false);
  assert.deepEqual(calls, [FREE1, FREE2]);
  assert.equal(res.budget.runs, 21);
  assert.equal(res.budget.paid_calls, 1);
  assert.equal(d1.row().paid_calls, 1);
}

// paid 失败也计预算（原子抢占在调用前完成）
{
  const d1 = new FakeD1({ day: DAY, runs: 19, paid_calls: 0, updated_at: 0 });
  const { res, calls } = await runWorker({
    d1,
    behavior: { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": FAIL },
  });
  assert.equal(res.ok, false);
  assert.deepEqual(calls, [FREE1, FREE2, "deepseek-flash"]);
  assert.equal(res.budget.paid_calls, 1);
  assert.equal(d1.row().paid_calls, 1);
  // 付费尝试已消费额度：失败返回 usedPaid=true（与 budget.paid_calls 记账一致）
  assert.equal(res.usedPaid, true);
}

// D1 不可用：free 可跑但 paid 关闭
{
  const okRun = await runWorker({ d1: null, behavior: { [FREE1]: okText("free-ok") } });
  assert.equal(okRun.res.ok, true);
  assert.equal(okRun.res.via, "free");
  assert.equal(okRun.res.budget.enforced, false);

  const failRun = await runWorker({
    d1: null,
    behavior: { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": okText("paid") },
  });
  assert.equal(failRun.res.ok, false);
  assert.deepEqual(failRun.calls, [FREE1, FREE2]);
  assert.equal(failRun.res.budget.enforced, false);
}

// validateText：首个 free 输出无数字判无效，继续下一候选
{
  const d1 = new FakeD1();
  const { res, calls } = await runWorker({
    d1,
    behavior: { [FREE1]: okText("no digits"), [FREE2]: okText("42") },
    extra: { validateText: (t) => /\d+/.test(String(t || "")) },
  });
  assert.equal(res.ok, true);
  assert.equal(res.text, "42");
  assert.equal(res.modelId, FREE2);
  assert.deepEqual(calls, [FREE1, FREE2]);
  assert.equal(res.attempts[0].ok, false);
  assert.equal(res.attempts[0].error, "validate_failed");
}

// ---------- 真实 chatCompletions + mock fetch：finish=length 内部重试受总墙钟约束 ----------
{
  const nativeFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    await new Promise((r) => setTimeout(r, 450));
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            { finish_reason: "length", message: { content: "partial answer" } },
          ],
          usage: { completion_tokens: 12, total_tokens: 20 },
        }),
    };
  };
  try {
    const d1 = new FakeD1();
    const t0 = Date.now();
    const res = await runBackgroundModelTask(ENV, {
      kv: fakeKv(),
      d1,
      models: workerModels,
      runtime: {},
      now: NOW,
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 450,
      budgetMs: 1200,
      chatFn: chatCompletions,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.ok(elapsed <= 1200, `wall clock ${elapsed}ms exceeds budgetMs=1200`);
    // roundDeadline 剩余不足 10s 时 length 重试被门控：无超预算的内部重试（仅首候选一次请求）
    assert.equal(fetchCalls, 1);
    assert.equal(res.usedPaid, false);
    assert.equal(res.budget.runs, 1);
  } finally {
    globalThis.fetch = nativeFetch;
  }
}

// ---------- 并发条件 claim：同一 day allowance=1 时只有一个付费调用可抢占，绝不超发 ----------
{
  const d1 = new FakeD1({ day: DAY, runs: 20, paid_calls: 0, updated_at: 0 });
  const calls = [];
  const chatFn = makeChat(
    { [FREE1]: FAIL, [FREE2]: FAIL, "deepseek-flash": okText("paid-winner") },
    calls
  );
  const runOne = () =>
    runBackgroundModelTask(ENV, {
      kv: fakeKv(),
      d1,
      models: workerModels,
      runtime: {},
      now: NOW,
      messages: [{ role: "user", content: "hi" }],
      chatFn,
    });
  const results = await Promise.all([runOne(), runOne()]);
  const oks = results.filter((r) => r.ok);
  const fails = results.filter((r) => !r.ok);
  assert.equal(oks.length, 1);
  assert.equal(oks[0].usedPaid, true);
  assert.equal(fails.length, 1);
  assert.equal(fails[0].error, "budget_cap");
  assert.equal(fails[0].usedPaid, false);
  assert.equal(calls.filter((m) => m === "deepseek-flash").length, 1);
  assert.equal(d1.row().paid_calls, 1);
}

// ---------- qa-dedupe judgeSame 集成（注入 fake worker） ----------
{
  let captured = null;
  const fakeRun = async (env, opts) => {
    captured = opts;
    return { ok: true, text: "2" };
  };
  const j = await judgeSame(
    {},
    "你们有哪些产品？",
    [{ question: "有哪些设备" }, { question: "保修吗" }],
    { runBackgroundModelTask: fakeRun, d1: null }
  );
  assert.equal(j.pick, 2);
  assert.equal(captured.temperature, 0);
  assert.equal(captured.maxTokens, 512);
  assert.equal(captured.timeoutMs, 15000);
  assert.equal(captured.taskName, "qa_dedupe_judge");
  assert.ok(captured.messages[0].content.includes("你们有哪些产品？"));
  assert.equal(captured.validateText("abc"), false);
  assert.equal(captured.validateText("2"), true);

  const jFail = await judgeSame({}, "q", [{ question: "a" }], {
    runBackgroundModelTask: async () => ({ ok: false, error: "boom" }),
    d1: null,
  });
  assert.equal(jFail.pick, -1);
  assert.equal(jFail.error, "boom");

  const jThrow = await judgeSame({}, "q", [{ question: "a" }], {
    runBackgroundModelTask: async () => {
      throw new Error("worker_threw");
    },
    d1: null,
  });
  assert.equal(jThrow.pick, -1);
  assert.equal(jThrow.error, "worker_threw");
}

// ---------- 静态断言：无硬编码裁判端点/直连 fetch、无 KV 写 ----------
const qaSrc = fs.readFileSync(path.join(root, "functions/lib/qa-dedupe.js"), "utf8");
assert.ok(!qaSrc.includes("api.deepseek.com"));
assert.ok(!qaSrc.includes("JUDGE_URL"));
assert.ok(!qaSrc.includes("JUDGE_MODEL"));
assert.ok(!/fetch\(/.test(qaSrc));
assert.ok(qaSrc.includes("runBackgroundModelTask"));
assert.ok(qaSrc.includes("export async function judgeSame"));

const workerSrc = fs.readFileSync(
  path.join(root, "functions/lib/background-worker.js"),
  "utf8"
);
assert.ok(!/\.put\(/.test(workerSrc));
assert.ok(!workerSrc.includes("markModelCooldown"));
assert.ok(workerSrc.includes("readOnly: true"));

console.log("test_background_worker.mjs ok");
