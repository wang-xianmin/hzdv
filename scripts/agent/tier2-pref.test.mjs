/**
 * 第 2 梯队「当前首选」指针（额度耗尽跳过）回归测试
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules。
 *   - mock KV（记录 put 的完整 opts，用于断言 expirationTtl）
 *   - mock fetch（用于 D7：openai-compat 流式 SSE 错误帧回填的行为验证）
 *   - 端点接线用静态断言（读源码文本）⇒ 反向护栏「lib 写了但端点没接」时干净红
 *
 * 用法：node scripts/agent/tier2-pref.test.mjs
 * 退出码：0 = 全绿；1 = 有断言失败（fail-fast，首红即定位点）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const LIB_PATH = path.resolve(ROOT, "agent/functions/lib/tier2-preference.js");

const {
  TIER2_PREF_KV_KEY,
  readTier2Preference,
  isQuotaError,
  rotateTier2Queue,
  noteQuotaFailure,
  collectTier2Identities,
  ttlToUtcMidnight,
} = await import(LIB_PATH);

const {
  chatCompletionsStream,
} = await import(path.resolve(ROOT, "agent/functions/lib/openai-compat.js"));

/* ------------------------------------------------------------------ mock KV */

function makeKv() {
  const puts = [];
  const store = new Map();
  return {
    puts,
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value, opts) {
      puts.push({ key, value, opts });
      store.set(key, value);
    },
  };
}

const env = {};

/* --------------------------------------------------------------- 队列形状 */

const T2_A = { tier: 2, modelId: "m-a", label: "A" };
const T2_B = { tier: 2, modelId: "m-b", label: "B" };
const T2_C = { tier: 2, modelId: "m-c", label: "C" };
const T1_X = { tier: 1, modelId: "t1-x", label: "X" };
const T3_Y = { tier: 3, modelId: "t3-y", label: "Y" };

/** llm-chat 形状：{ target, via } 包装 */
const chatQueue = [
  { target: T2_A, via: "auto→tier2" },
  { target: T2_B, via: "auto→tier2" },
  { target: T2_C, via: "auto→tier2" },
];
/** llm-plan 形状：裸模型行 */
const planQueue = [T2_A, T2_B, T2_C];

/** 模拟调用点：只有额度类失败才拨动 */
async function callSite(result, target, queue, state, kv) {
  if (!isQuotaError(result)) return false;
  return noteQuotaFailure(env, kv, target, queue, state);
}

/* ================================================================== T1 判别 */

console.log("T1 额度类判别真值表");
assert.equal(isQuotaError({ ok: false, status: 429, error: "Too Many Requests" }), true);
assert.equal(isQuotaError({ ok: false, status: 200, error: "insufficient_quota" }), true);
assert.equal(isQuotaError({ ok: false, status: 200, error: "额度不足" }), true);
assert.equal(isQuotaError({ ok: false, status: 200, error: "insufficient quota" }), true);
assert.equal(isQuotaError({ ok: false, status: 200, data: { code: "Arrearage" } }), true);
assert.equal(isQuotaError({ ok: false, status: 200, data: { message: "余额不足，请充值" } }), true);
assert.equal(
  isQuotaError({ ok: false, status: 200, data: { error: { code: "resource_exhausted" } } }),
  true
);
assert.equal(isQuotaError({ ok: false, status: 401, error: "invalid api key" }), false);
assert.equal(isQuotaError({ ok: false, status: 403, error: "forbidden" }), false);
assert.equal(isQuotaError({ ok: false, status: 0, error: "请求超时" }), false);
assert.equal(isQuotaError({ ok: false, status: 500, error: "internal" }), false);
assert.equal(isQuotaError({ ok: false, status: 502, error: "proxy_error" }), false);
assert.equal(isQuotaError({ ok: false, status: 504, error: "upstream timeout" }), false);
assert.equal(
  isQuotaError({ ok: false, status: 200, error: "上游返回空内容（检查 Model ID「x」）" }),
  false
);
assert.equal(isQuotaError({ ok: false, status: 200, error: "上游流式返回空内容" }), false);
assert.equal(isQuotaError({ ok: false, status: 200, error: "empty stream" }), false);
assert.equal(isQuotaError({ ok: false, status: 200, error: "empty" }), false);
assert.equal(isQuotaError({ ok: false, status: 200, error: "环境变量未配置：ALIYUN_MAAS_API_KEY" }), false);
assert.equal(isQuotaError({ ok: false, status: 200, error: "上游返回了一些无关内容" }), false);
assert.equal(isQuotaError({ ok: false, status: 200, error: "context length exceeded" }), false);
assert.equal(isQuotaError(null), false);
assert.equal(isQuotaError(undefined), false);
assert.equal(isQuotaError({ ok: true, status: 200, data: { choices: [{ message: { content: "hi" } }] } }), false);
console.log("  ✅ T1");

/* ================================================================== T2 旋转 */

console.log("T2 tier2 段前旋");
{
  const out = rotateTier2Queue(chatQueue, "m-c");
  assert.deepEqual(out.map((i) => i.target.modelId), ["m-c", "m-a", "m-b"]);
  // 段内其余成员保持相对顺序（稳定轮转）
  assert.deepEqual(out.map((i) => i.target.modelId).slice(1), ["m-a", "m-b"]);
  // 不改原数组
  assert.deepEqual(chatQueue.map((i) => i.target.modelId), ["m-a", "m-b", "m-c"]);
}
console.log("  ✅ T2");

/* ============================================== T3/T4/T5 无指针·失效·非tier2 */

console.log("T3 无指针 ⇒ 恒等");
{
  assert.equal(rotateTier2Queue(chatQueue, ""), chatQueue);
  assert.equal(rotateTier2Queue(chatQueue, null), chatQueue);
  assert.equal(rotateTier2Queue(chatQueue, undefined), chatQueue);
  assert.deepEqual(chatQueue.map((i) => i.target.modelId), ["m-a", "m-b", "m-c"]);
}

console.log("T4 失效指针 ⇒ 恒等");
{
  const out = rotateTier2Queue(chatQueue, "已删除模型");
  assert.equal(out, chatQueue);
  assert.deepEqual(out.map((i) => i.target.modelId), ["m-a", "m-b", "m-c"]);
}

console.log("T5 指针不在 tier2 段 ⇒ tier2 段与其它段零扰动");
{
  const mixed = [
    { target: T1_X, via: "auto→tier1" },
    { target: T2_A, via: "auto→tier2" },
    { target: T2_B, via: "auto→tier2" },
    { target: T3_Y, via: "auto→tier3" },
  ];
  const out = rotateTier2Queue(mixed, "t1-x");
  assert.equal(out, mixed);
  assert.deepEqual(out.map((i) => i.target.modelId), ["t1-x", "m-a", "m-b", "t3-y"]);
  // tier2 段长度 1 ⇒ 旋转是恒等变换（routeTier∈{0,1} 的单兜底场景）
  const single = [
    { target: T1_X, via: "auto→tier1" },
    { target: T2_A, via: "auto→tier2" },
  ];
  assert.equal(rotateTier2Queue(single, "m-a"), single);
}
console.log("  ✅ T3/T4/T5");

/* ============================================================== T6 两种形状 */

console.log("T6 两种队列形状行为一致");
{
  const a = rotateTier2Queue(chatQueue, "m-b").map((i) => i.target.modelId);
  const b = rotateTier2Queue(planQueue, "m-b").map((i) => i.modelId);
  assert.deepEqual(a, b);
  assert.deepEqual(a, ["m-b", "m-a", "m-c"]);
  assert.deepEqual(collectTier2Identities(chatQueue), ["m-a", "m-b", "m-c"]);
  assert.deepEqual(collectTier2Identities(planQueue), ["m-a", "m-b", "m-c"]);
}
console.log("  ✅ T6");

/* ================================================================== T7 TTL */

console.log("T7 TTL 数学");
{
  const ttl = ttlToUtcMidnight();
  assert.ok(ttl > 0 && ttl <= 86400, "ttl 必须在 (0, 86400]");
  assert.ok(ttl >= 60, "Workers KV 的 expirationTtl 下限是 60 秒");
  const nowSec = Math.floor(Date.now() / 1000);
  const nextMidnight = (nowSec + (86400 - (nowSec % 86400))) * 1000;
  assert.ok(Date.now() + ttl * 1000 >= nextMidnight, "过期时刻不得早于下一个 UTC 零点");
  // 定点：UTC 正午 ⇒ 剩半日
  assert.equal(ttlToUtcMidnight(Date.UTC(2026, 0, 1, 12, 0, 0)), 43200);
  // 零点前 10 秒 ⇒ 被夹逼到 60
  assert.equal(ttlToUtcMidnight(Date.UTC(2026, 0, 1, 23, 59, 50)), 60);
}
console.log("  ✅ T7");

/* ============================== T8 额度拨动（写预算组：首个失败点即定位点） */

console.log("T8 额度失败 ⇒ put 恰 1 次，值为原序列里的后继");
{
  const kv = makeKv();
  const state = { noted: false, enabled: true };
  const wrote = await callSite(
    { ok: false, status: 429, error: "Too Many Requests" },
    T2_A,
    chatQueue,
    state,
    kv
  );
  assert.equal(wrote, true, "额度失败应写入指针");
  assert.equal(kv.puts.length, 1, "每请求 ≤1 put");
  assert.equal(kv.puts[0].key, TIER2_PREF_KV_KEY);
  assert.equal(kv.puts[0].key, "hzdv:llm_tier2_pref_v1");
  const val = JSON.parse(kv.puts[0].value);
  assert.equal(val.modelId, "m-b", "指针 = 失败者在原序列里的后继");
  assert.ok(typeof val.ts === "number" && val.ts > 0, "value 须带 ts");
  assert.ok(typeof val.reason === "string" && val.reason.length > 0, "value 须带 reason");
  const ttl = kv.puts[0].opts.expirationTtl;
  assert.ok(ttl >= 60 && ttl <= 86400, "put 必须带到 UTC 零点的 expirationTtl");

  // 原序列语义：指针已把队列前旋成 [m-b, m-a, m-c] 时，m-b 的后继仍按原序列算 = m-c
  const kv2 = makeKv();
  const state2 = { noted: false, enabled: true };
  const rotated = rotateTier2Queue(chatQueue, "m-b");
  assert.deepEqual(rotated.map((i) => i.target.modelId), ["m-b", "m-a", "m-c"]);
  await callSite({ ok: false, status: 429, error: "429" }, T2_B, chatQueue, state2, kv2);
  assert.equal(JSON.parse(kv2.puts[0].value).modelId, "m-c", "后继按【原序列】算，不按旋转后的队列");
}
console.log("  ✅ T8");

console.log("T8b 端点接线静态断言（额度拨动链路必须已接上）");
{
  const chatSrc = fs.readFileSync(path.join(ROOT, "agent/functions/api/llm-chat.js"), "utf8");
  const planSrc = fs.readFileSync(path.join(ROOT, "agent/functions/api/llm-plan.js"), "utf8");
  for (const [name, src] of [["llm-chat", chatSrc], ["llm-plan", planSrc]]) {
    assert.ok(
      src.includes("../lib/tier2-preference.js"),
      `${name} 未 import tier2-preference.js ⇒ 拨动链路没接上`
    );
    assert.ok(src.includes("readTier2Preference("), `${name} 未读指针`);
    assert.ok(src.includes("rotateTier2Queue("), `${name} 未旋转 tier2 段`);
    assert.ok(src.includes("isQuotaError("), `${name} 未做额度判别`);
    assert.ok(src.includes("noteQuotaFailure("), `${name} 未挂额度拨动钩子`);
  }
}
console.log("  ✅ T8b");

/* ================================================================ T9 成功零 put */

console.log("T9 成功路径 ⇒ 0 put");
{
  const kv = makeKv();
  const state = { noted: false, enabled: true };
  const okResult = {
    ok: true,
    status: 200,
    data: { choices: [{ message: { content: "你好" } }] },
  };
  const wrote = await callSite(okResult, T2_A, chatQueue, state, kv);
  assert.equal(wrote, false);
  assert.equal(kv.puts.length, 0, "成功路径零 put");
  assert.equal(state.noted, false);
}
console.log("  ✅ T9");

/* ========================================================== T10 非额度零 put */

console.log("T10 非额度类失败 ⇒ 0 put");
{
  const cases = [
    { ok: false, status: 401, error: "invalid api key" },
    { ok: false, status: 403, error: "forbidden" },
    { ok: false, status: 0, error: "请求超时" },
    { ok: false, status: 502, error: "proxy_error" },
    { ok: false, status: 504, error: "upstream timeout" },
    { ok: false, status: 200, error: "上游返回空内容（检查 Model ID「x」）" },
    { ok: false, status: 200, error: "empty stream" },
    { ok: false, status: 200, error: "环境变量未配置：X" },
  ];
  for (const c of cases) {
    const kv = makeKv();
    const state = { noted: false, enabled: true };
    const wrote = await callSite(c, T2_A, chatQueue, state, kv);
    assert.equal(wrote, false, "非额度失败不得拨动：" + JSON.stringify(c));
    assert.equal(kv.puts.length, 0, "非额度失败零 put：" + JSON.stringify(c));
  }
}
console.log("  ✅ T10");

/* ====================================================== T11 tier1/tier3 零 put */

console.log("T11 tier1 / tier3 失败 ⇒ 0 put");
{
  for (const target of [T1_X, T3_Y]) {
    const kv = makeKv();
    const state = { noted: false, enabled: true };
    const wrote = await callSite({ ok: false, status: 429, error: "429" }, target, chatQueue, state, kv);
    assert.equal(wrote, false);
    assert.equal(kv.puts.length, 0, "只有 tier2 才拨动");
  }
}
console.log("  ✅ T11");

/* ========================================================= T12 每请求 ≤1 put */

console.log("T12 同一请求内多次额度失败 ⇒ 仍只 put 1 次");
{
  const kv = makeKv();
  const state = { noted: false, enabled: true };
  await callSite({ ok: false, status: 429, error: "429" }, T2_A, chatQueue, state, kv);
  await callSite({ ok: false, status: 429, error: "429" }, T2_B, chatQueue, state, kv);
  await callSite({ ok: false, status: 429, error: "429" }, T2_C, chatQueue, state, kv);
  assert.equal(kv.puts.length, 1, "每请求 ≤1 put（请求级 reqState 去重）");
  assert.equal(state.noted, true);
}
console.log("  ✅ T12");

/* =============================================== T13 并发 last-write-wins 收敛 */

console.log("T13 并发 last-write-wins 收敛到合法 tier2 身份");
{
  const kv = makeKv();
  const s1 = { noted: false, enabled: true };
  const s2 = { noted: false, enabled: true };
  await Promise.all([
    noteQuotaFailure(env, kv, T2_A, chatQueue, s1),
    noteQuotaFailure(env, kv, T2_B, chatQueue, s2),
  ]);
  const raw = await kv.get(TIER2_PREF_KV_KEY);
  assert.ok(raw, "并发后指针应存在");
  const v = JSON.parse(raw);
  assert.ok(["m-a", "m-b", "m-c"].includes(v.modelId), "指针必须落在合法 tier2 身份上");
  const q2 = rotateTier2Queue(chatQueue, v.modelId);
  assert.equal(q2[0].target.modelId, v.modelId, "旋转后队首必须是指针模型");
}
console.log("  ✅ T13");

/* ============================================================ T14 fail-open */

console.log("T14 fail-open（get/put 抛异常都不外泄）");
{
  const badKv = {
    async get() {
      throw new Error("kv down");
    },
    async put() {
      throw new Error("kv down");
    },
  };
  const pref = await readTier2Preference(badKv);
  assert.equal(pref, null, "get 异常 ⇒ null，不抛");
  const state = { noted: false, enabled: true };
  const wrote = await noteQuotaFailure(env, badKv, T2_A, chatQueue, state);
  assert.equal(wrote, false, "put 异常 ⇒ false，不抛");
  // 值损坏 ⇒ null，不抛
  const corruptKv = makeKv();
  corruptKv.store.set(TIER2_PREF_KV_KEY, "{not json");
  assert.equal(await readTier2Preference(corruptKv), null);
  // 空 modelId ⇒ null
  const emptyKv = makeKv();
  emptyKv.store.set(TIER2_PREF_KV_KEY, JSON.stringify({ ts: 1 }));
  assert.equal(await readTier2Preference(emptyKv), null);
  // 读回来的指针形状
  const okKv = makeKv();
  await noteQuotaFailure(env, okKv, T2_A, chatQueue, { noted: false, enabled: true });
  const back = await readTier2Preference(okKv);
  assert.equal(back.modelId, "m-b");
  assert.ok(back.ts > 0);
}
console.log("  ✅ T14");

/* ============================ T15 D7：流式 SSE 错误帧回填（仅 full 空时） */

console.log("T15 D7 openai-compat 流式错误帧回填");
{
  const encoder = new TextEncoder();
  function mockFetch(lines, status = 200) {
    const chunks = lines.map((l) => encoder.encode(l));
    let i = 0;
    globalThis.fetch = async () => ({
      ok: true,
      status,
      body: {
        getReader() {
          return {
            async read() {
              if (i >= chunks.length) return { done: true, value: undefined };
              return { done: false, value: chunks[i++] };
            },
          };
        },
      },
    });
  }
  const args = {
    baseUrl: "https://example.invalid/v1",
    apiKey: "sk-test",
    model: "m-test",
    messages: [{ role: "user", content: "hi" }],
  };

  // ① 代理错误帧（上游 429）⇒ 回填 status / error
  mockFetch([
    'data: {"error":{"message":"{\\"error\\":{\\"message\\":\\"insufficient_quota\\"}}","status":429}}\n\n',
    "data: [DONE]\n\n",
  ]);
  const r1 = await chatCompletionsStream(args);
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 429, "错误帧的 status 必须回填");
  assert.ok(
    String(r1.error).indexOf("insufficient_quota") >= 0,
    "上游原文必须保留（额度白名单才能命中）"
  );

  // ② 正常 delta 路径一字不改
  mockFetch([
    'data: {"choices":[{"delta":{"content":"he"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"llo"}}]}\n\n',
    "data: [DONE]\n\n",
  ]);
  const r2 = await chatCompletionsStream(args);
  assert.equal(r2.ok, true);
  assert.equal(r2.text, "hello");
  assert.equal(r2.error, undefined);

  // ③ partial content 护栏：已流出内容后出现错误帧 ⇒ 忽略错误帧，保住 partial
  mockFetch([
    'data: {"choices":[{"delta":{"content":"已输出"}}]}\n\n',
    'data: {"error":{"message":"boom","status":429}}\n\n',
    "data: [DONE]\n\n",
  ]);
  const r3 = await chatCompletionsStream(args);
  assert.equal(r3.ok, true, "full 非空 ⇒ 忽略错误帧");
  assert.equal(r3.text, "已输出", "partial 内容不得丢失");
}
console.log("  ✅ T15");

/* =========================================== T16 指针键与模型库键严格分离 */

console.log("T16 指针键与模型库键严格分离");
{
  assert.equal(TIER2_PREF_KV_KEY, "hzdv:llm_tier2_pref_v1");
  assert.notEqual(TIER2_PREF_KV_KEY, "hzdv:llm_models_v1");
  const src = fs.readFileSync(LIB_PATH, "utf8");
  // 去掉注释后再查（注释里可以解释「绝不写模型库键」）
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  assert.ok(
    code.indexOf("hzdv:llm_models_v1") < 0,
    "新 lib 的代码里绝不能出现模型库键"
  );
  assert.ok(
    code.indexOf("llm_models_v1") < 0,
    "新 lib 的代码里绝不能出现模型库键"
  );
}
console.log("  ✅ T16");

console.log("\n全部通过 ✅");
