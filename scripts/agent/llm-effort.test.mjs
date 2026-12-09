/**
 * AI 模型库 reasoning.effort（none/low/high/max）回归测试
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules。
 *   - mock fetch（捕获请求体，断言 reasoning 注入位）
 *   - mock KV（记录 put，断言零 backfill / 零迁移）
 *   - 端点接线用静态断言（读源码文本）⇒ 反向护栏「lib 写了但端点没接」时干净红
 *
 * 用法：node scripts/agent/llm-effort.test.mjs
 * 退出码：0 = 全绿；1 = 有断言失败（fail-fast，首红即定位点）
 *
 * 反向护栏用法（实施者自测）：
 *   git stash push -- agent/functions/lib/llm-models-store.js agent/functions/lib/openai-compat.js
 *   node scripts/agent/llm-effort.test.mjs ; echo "exit=$?"   # 期望 exit=1 且首红在注入断言
 *   git stash pop
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const LIB_EFFORT_PATH = path.resolve(ROOT, "agent/functions/lib/llm-effort.js");
const LIB_STORE_PATH = path.resolve(ROOT, "agent/functions/lib/llm-models-store.js");
const LIB_COMPAT_PATH = path.resolve(ROOT, "agent/functions/lib/openai-compat.js");

const { normalizeEffort, effortBody, EFFORT_VALUES } = await import(LIB_EFFORT_PATH);
const { normalizeModel, toPickerItems, loadLlmModels } = await import(LIB_STORE_PATH);
const { chatCompletions, chatCompletionsStream } = await import(LIB_COMPAT_PATH);

/* ------------------------------------------------------------------ 工具 */

function readSrc(rel) {
  return fs.readFileSync(path.resolve(ROOT, rel), "utf8");
}

function walkJs(dir, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJs(p, acc);
    else if (e.name.endsWith(".js")) acc.push(p);
  }
  return acc;
}

/** 取某个调用点所在的参数块文本（从 marker 到第一个 });） */
function callBlock(src, marker) {
  const i = src.indexOf(marker);
  assert.ok(i >= 0, "找不到调用点：" + marker);
  const j = src.indexOf("});", i);
  assert.ok(j > i, "调用点没有闭合：" + marker);
  return src.slice(i, j);
}

/* ------------------------------------------------------------------ mock KV */

function makeKv(initial) {
  const puts = [];
  const store = new Map();
  if (initial) {
    for (const k of Object.keys(initial)) store.set(k, initial[k]);
  }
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

/* ------------------------------------------------------------------ mock fetch */

/** 捕获请求体 */
function captureFetch(response) {
  const captured = { url: null, init: null };
  globalThis.fetch = async (url, init) => {
    captured.url = String(url);
    captured.init = init;
    return response;
  };
  return captured;
}

function jsonResponse(text) {
  return {
    ok: true,
    status: 200,
    text: async () => text,
  };
}

function sseResponse(lines) {
  const encoder = new TextEncoder();
  const chunks = lines.map((l) => encoder.encode(l));
  let i = 0;
  return {
    ok: true,
    status: 200,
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
  };
}

const OK_TEXT = '{"choices":[{"message":{"content":"hi"}}]}';
const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"he"}}]}\n\n',
  "data: [DONE]\n\n",
];

const CALL_ARGS = {
  baseUrl: "https://example.invalid/v1",
  apiKey: "sk-test",
  model: "m-test",
  messages: [{ role: "user", content: "hi" }],
};

/* ========================================================== T1 值域真值表 */

console.log("T1 normalizeEffort 真值表（吃整行 + 值形双兼容）");
{
  // 整行形态（store 的 normalizeModel 用这个形态）
  assert.equal(normalizeEffort({ effort: "none" }), "none");
  assert.equal(normalizeEffort({ effort: "low" }), "low");
  assert.equal(normalizeEffort({ effort: "high" }), "high");
  assert.equal(normalizeEffort({ effort: "max" }), "max");
  // 大小写不敏感（D1=A）
  assert.equal(normalizeEffort({ effort: "None" }), "none");
  assert.equal(normalizeEffort({ effort: "LOW" }), "low");
  assert.equal(normalizeEffort({ effort: "HIGH" }), "high");
  assert.equal(normalizeEffort({ effort: "MAX" }), "max");
  // 前后空白
  assert.equal(normalizeEffort({ effort: " high " }), "high");
  // 空 / 缺字段 / null / undefined
  assert.equal(normalizeEffort({}), "");
  assert.equal(normalizeEffort({ effort: "" }), "");
  assert.equal(normalizeEffort({ effort: "   " }), "");
  assert.equal(normalizeEffort({ effort: null }), "");
  assert.equal(normalizeEffort({ effort: undefined }), "");
  assert.equal(normalizeEffort(null), "");
  assert.equal(normalizeEffort(undefined), "");
  // 乱值一律归空（= 不传），绝不静默变成 none
  assert.equal(normalizeEffort({ effort: "abc" }), "");
  assert.equal(normalizeEffort({ effort: "high-ish" }), "");
  assert.equal(normalizeEffort({ effort: "HIGHEST" }), "");
  assert.equal(normalizeEffort({ effort: 123 }), "");
  assert.equal(normalizeEffort({ effort: {} }), "");
  assert.equal(normalizeEffort({ effort: [] }), "");
  assert.equal(normalizeEffort({ effort: true }), "");
  // 值形（双形兼容：Debugger 复审 0bffa222dc40 必改注记）
  assert.equal(normalizeEffort("low"), "low");
  assert.equal(normalizeEffort("None"), "none");
  assert.equal(normalizeEffort(" high "), "high");
  assert.equal(normalizeEffort(""), "");
  assert.equal(normalizeEffort("garbage"), "");
  // 值域白名单
  assert.deepEqual(EFFORT_VALUES, ["none", "low", "high", "max"]);
  assert.equal(EFFORT_VALUES.indexOf(""), -1, "空不是白名单成员");
  assert.equal(EFFORT_VALUES.indexOf("medium"), -1, "白名单只有四档");
}
console.log("  ✅ T1");

/* ================================================== T2 normalizeModel 行形状 */

console.log("T2 normalizeModel 行形状 + 行级保险丝");
{
  // 旧行（无 effort 键）
  const old = normalizeModel({
    id: "m1",
    label: "L",
    modelId: "x",
    baseUrl: "https://e.invalid/v1",
    tier: 2,
    order: 0,
  });
  assert.equal(old.effort, "", "旧行无 effort ⇒ 惰性空（不报错、不迁移）");
  assert.ok("effort" in old, "行里必须有 effort 键（形状稳定）");

  // 行级保险丝（Debugger 0bffa222dc40 必改注记：这条红了就是契约打架）
  assert.equal(
    normalizeModel({ modelId: "x", effort: "low" }).effort,
    "low",
    "行级保险丝：normalizeModel({modelId:'x',effort:'low'}).effort 必须 === 'low'"
  );
  assert.equal(normalizeModel({ modelId: "x", effort: "none" }).effort, "none");
  assert.equal(normalizeModel({ modelId: "x", effort: "HIGH" }).effort, "high");
  assert.equal(normalizeModel({ modelId: "x", effort: "zzz" }).effort, "");
  assert.equal(normalizeModel({ modelId: "x" }).effort, "");

  // 既有十项一个不少 + 键序不变、effort 在末尾
  const keys = Object.keys(old);
  assert.deepEqual(
    keys.slice(0, 10),
    [
      "id",
      "label",
      "modelId",
      "baseUrl",
      "apiKeyEnv",
      "tier",
      "order",
      "enabled",
      "caps",
      "notes",
    ],
    "既有十项的键序必须不变"
  );
  assert.equal(keys[10], "effort", "effort 追加在末尾");
  assert.equal(keys.length, 11);
}
console.log("  ✅ T2");

/* ======================================================= T3 effortBody 两形态 */

console.log("T3 effortBody 两形态");
{
  assert.deepEqual(effortBody({ effort: "high" }), { reasoning: { effort: "high" } });
  assert.deepEqual(effortBody({ effort: "none" }), { reasoning: { effort: "none" } });
  assert.deepEqual(effortBody({ effort: "max" }), { reasoning: { effort: "max" } });
  // 空 ⇒ 严格 null（不是 {}、不是 {reasoning:{effort:""}}）⇒ 请求体不出现 reasoning 键
  assert.equal(effortBody({ effort: "" }), null);
  assert.equal(effortBody({}), null);
  assert.equal(effortBody(null), null);
  assert.equal(effortBody(undefined), null);
  assert.equal(effortBody({ effort: "zzz" }), null);
  assert.notDeepEqual(effortBody({}), {}, "空必须是 null 而不是空对象");
}
console.log("  ✅ T3");

/* ================================================== T4 同步路径注入（mock fetch） */

console.log("T4 chatCompletions body 注入");
{
  // ① 非空 ⇒ 含 reasoning，且与 temperature/max_tokens 共存
  let cap = captureFetch(jsonResponse(OK_TEXT));
  let r = await chatCompletions({
    ...CALL_ARGS,
    extraBody: effortBody({ effort: "high" }),
  });
  assert.equal(r.ok, true, "上游 200 正常响应应 ok");
  let body = JSON.parse(cap.init.body);
  assert.deepEqual(body.reasoning, { effort: "high" }, "同步路径必须注入 reasoning.effort");
  assert.equal(body.temperature, 0.2, "temperature 必须共存");
  assert.equal(body.max_tokens, 256, "max_tokens 必须共存");
  assert.equal(body.model, "m-test");
  assert.equal(body.messages.length, 1);

  // ② 空 ⇒ 请求体里【不出现】reasoning 键（deepEqual 口径）
  cap = captureFetch(jsonResponse(OK_TEXT));
  await chatCompletions({ ...CALL_ARGS, extraBody: effortBody({}) });
  body = JSON.parse(cap.init.body);
  assert.equal("reasoning" in body, false, "空 effort ⇒ 请求体不得出现 reasoning 键");
  assert.deepEqual(
    Object.keys(body).sort(),
    ["max_tokens", "messages", "model", "temperature"],
    "空 effort ⇒ 请求体形状与改动前逐字一致"
  );
}
console.log("  ✅ T4");

/* ================================================== T5 流式路径注入（独立断言） */

console.log("T5 chatCompletionsStream body 注入（生产主路径）");
{
  // ① 非空 ⇒ 含 reasoning
  let cap = captureFetch(sseResponse(SSE_OK));
  let r = await chatCompletionsStream({
    ...CALL_ARGS,
    extraBody: effortBody({ effort: "max" }),
  });
  assert.equal(r.ok, true, "流式正常 delta 应 ok");
  let body = JSON.parse(cap.init.body);
  assert.deepEqual(body.reasoning, { effort: "max" }, "流式路径必须注入 reasoning.effort");
  assert.equal(body.stream, true, "stream 标记必须保留");
  assert.equal(body.temperature, 0.2);
  assert.equal(body.max_tokens, 512);

  // ② 空 ⇒ 请求体里【不出现】reasoning 键
  cap = captureFetch(sseResponse(SSE_OK));
  await chatCompletionsStream({ ...CALL_ARGS, extraBody: effortBody({}) });
  body = JSON.parse(cap.init.body);
  assert.equal("reasoning" in body, false, "空 effort ⇒ 流式请求体不得出现 reasoning 键");
  assert.deepEqual(
    Object.keys(body).sort(),
    ["max_tokens", "messages", "model", "stream", "temperature"],
    "空 effort ⇒ 流式请求体形状与改动前逐字一致"
  );
}
console.log("  ✅ T5");

/* =============================================== T6 流式签名补口（静态断言） */

console.log("T6 chatCompletionsStream 签名与 body 补口");
{
  const src = readSrc("agent/functions/lib/openai-compat.js");
  const i = src.indexOf("export async function chatCompletionsStream");
  assert.ok(i >= 0, "找不到 chatCompletionsStream");
  const fn = src.slice(i);
  assert.ok(fn.indexOf("extraBody = null") >= 0, "流式签名必须补 extraBody 形参");
  assert.ok(fn.indexOf("...(extraBody || {})") >= 0, "流式 body 必须展开 extraBody");
  const iStream = fn.indexOf("stream: true,");
  const iSpread = fn.indexOf("...(extraBody || {})");
  assert.ok(iStream >= 0 && iSpread > iStream, "展开必须放在 stream: true 之后（语义与同步路径一致）");
  // 同步路径的既有先例不得被动
  const sync = src.slice(src.indexOf("export async function chatCompletions"), i);
  assert.ok(sync.indexOf("extraBody = null") >= 0, "同步路径 extraBody 形参必须仍在");
  assert.ok(sync.indexOf("...(extraBody || {})") >= 0, "同步路径展开必须仍在");
}
console.log("  ✅ T6");

/* ============================================== T7 四处调用点同形（静态断言） */

console.log("T7 四个调用点同形接线");
{
  const chat = readSrc("agent/functions/api/llm-chat.js");
  const plan = readSrc("agent/functions/api/llm-plan.js");
  const ping = readSrc("agent/functions/api/llm-ping.js");

  const syncChat = callBlock(chat, "chatCompletions({");
  const streamChat = callBlock(chat, "chatCompletionsStream({");
  const planCall = callBlock(plan, "chatCompletions({");
  const pingCall = callBlock(ping, "chatCompletions({");

  assert.ok(
    syncChat.indexOf("extraBody: effortBody(target)") >= 0,
    "llm-chat 同步调用点缺 extraBody: effortBody(target)"
  );
  assert.ok(
    streamChat.indexOf("extraBody: effortBody(target)") >= 0,
    "llm-chat 流式调用点缺 extraBody: effortBody(target)"
  );
  assert.ok(
    planCall.indexOf("extraBody: effortBody(target)") >= 0,
    "llm-plan 调用点缺 extraBody: effortBody(target)"
  );
  assert.ok(
    pingCall.indexOf("extraBody: effortBody(target)") >= 0,
    "llm-ping 调用点缺 extraBody: effortBody(target)"
  );

  // import 也必须在（否则端点根本拿不到 helper）
  const importRe = /import\s*\{\s*effortBody\s*\}\s*from\s*"\.\.\/lib\/llm-effort\.js"/;
  assert.ok(importRe.test(chat), "llm-chat 缺 llm-effort.js import");
  assert.ok(importRe.test(plan), "llm-plan 缺 llm-effort.js import");
  assert.ok(importRe.test(ping), "llm-ping 缺 llm-effort.js import");
  assert.ok(
    /import\s*\{\s*normalizeEffort\s*\}\s*from\s*"\.\/llm-effort\.js"/.test(
      readSrc("agent/functions/lib/llm-models-store.js")
    ),
    "llm-models-store 缺 llm-effort.js import"
  );
}
console.log("  ✅ T7");

/* ============================================ T8 helper 单点（口径漂移护栏） */

console.log("T8 reasoning 属性键只允许出现在 llm-effort.js");
{
  const files = walkJs(path.resolve(ROOT, "agent/functions"), []);
  // 只认「属性键」形态：reasoning: / "reasoning": / 'reasoning':
  // （openai-compat.js 里既有的 reasoning_content 是另一个标识符，不算命中）
  const keyRe = /\breasoning\s*:/;
  const hits = files
    .filter((p) => keyRe.test(fs.readFileSync(p, "utf8")))
    .map((p) => path.relative(ROOT, p))
    .sort();
  assert.deepEqual(
    hits,
    ["agent/functions/lib/llm-effort.js"],
    "reasoning 属性键只允许出现在 agent/functions/lib/llm-effort.js（禁各处各拼 JSON 字面量）"
  );
}
console.log("  ✅ T8");

/* ================================================== T9 旧数据零迁移（mock KV） */

console.log("T9 旧数据零迁移（禁 backfill / 禁迁移 put）");
{
  const kv = makeKv({
    "hzdv:llm_models_v1": JSON.stringify({
      models: [
        {
          id: "m1",
          label: "A",
          modelId: "x",
          baseUrl: "https://e.invalid/v1",
          tier: 2,
          order: 0,
        },
      ],
      t1m: true,
      updatedAt: 1,
    }),
  });
  const loaded = await loadLlmModels(kv, {});
  assert.equal(kv.puts.length, 0, "存量库读取必须零 put（禁 backfill / 禁迁移）");
  assert.equal(loaded.models.length, 1);
  assert.equal(loaded.models[0].effort, "", "存量行 ⇒ 惰性空");
  assert.equal(loaded.models[0].id, "m1");
}
console.log("  ✅ T9");

/* ==================================================== T10 对外零泄露 */

console.log("T10 公开列表零泄露（toPickerItems 投影不动）");
{
  const row = normalizeModel({
    id: "m1",
    label: "A",
    modelId: "x",
    baseUrl: "https://e.invalid/v1",
    tier: 2,
    order: 0,
    effort: "high",
  });
  assert.equal(row.effort, "high", "admin 视角（全量行）能看到 effort");
  const items = toPickerItems([row]);
  assert.equal(items.length, 1);
  assert.equal("effort" in items[0], false, "公开投影不得暴露 effort");
  assert.deepEqual(
    Object.keys(items[0]).sort(),
    ["caps", "id", "label", "modelId", "order", "tier"],
    "公开投影仍是固定六字段"
  );
}
console.log("  ✅ T10");

/* ============================================ T11 UI 静态断言 + 戳纪律 */

console.log("T11 UI 控件/回填/收集 + index.html 戳纪律");
{
  const ui = readSrc("agent/public/ai-assist-models.js");
  assert.ok(ui.indexOf('data-f="effort"') >= 0, "UI 必须有 effort 控件");
  assert.ok(
    ui.indexOf('<select class="ai-models-input" data-f="effort">') >= 0,
    "effort 控件必须是 select（值域白名单同形，从源头消灭打错）"
  );
  assert.ok(ui.indexOf('<option value="">') >= 0, "必须有空档（= 不传）");
  for (const v of ["none", "low", "high", "max"]) {
    assert.ok(
      ui.indexOf('<option value="' + v + '">') >= 0,
      "缺少 option " + v
    );
  }
  assert.ok(
    ui.indexOf('card.querySelector(\'[data-f="effort"]\').value = m.effort || "";') >= 0,
    "必须有回填行 select.value = m.effort（漏了会把既有 effort 洗成空）"
  );
  assert.ok(
    ui.indexOf('effort: card.querySelector(\'[data-f="effort"]\').value') >= 0,
    "readCard 必须收集 effort 键（总是带 ⇒ merge 语义下可保留也可清空）"
  );

  const html = readSrc("index.html");
  assert.ok(
    html.indexOf("ai-assist-models.js?v=20261208mm1") < 0,
    "戳必须 bump（不得仍是 20261208mm1）"
  );
  assert.ok(
    html.indexOf("ai-assist-models.js?v=20261209eff1") >= 0,
    "戳应为 ?v=20261209eff1"
  );
  const scriptLines = html
    .split("\n")
    .filter((l) => l.indexOf("ai-assist-models.js") >= 0);
  assert.equal(scriptLines.length, 1, "index.html 里 ai-assist-models.js 只能有一行");

  // tools 必须全链零出现（默认关）
  const files = walkJs(path.resolve(ROOT, "agent/functions"), []);
  const toolHits = files.filter((p) => {
    const s = fs.readFileSync(p, "utf8");
    return /\btool_choice\b/.test(s) || /["']tools["']/.test(s);
  });
  assert.deepEqual(toolHits, [], "tools 必须全链零出现（默认关）");
}
console.log("  ✅ T11");

/* ====================================== T12 既有 extraBody 先例回归（不得破坏） */

console.log("T12 既有 extraBody 先例回归");
{
  const summary = readSrc("agent/functions/api/llm-summary.js");
  assert.ok(
    summary.indexOf('extraBody: { thinking: { type: "disabled" } }') >= 0,
    "llm-summary 的 thinking.disabled 先例不得回归破坏"
  );
  const intent = readSrc("agent/functions/lib/intent.js");
  assert.ok(intent.indexOf("cache_prompt") >= 0, "intent 的 cache_prompt 先例不得回归破坏");
  assert.ok(
    intent.indexOf("extraBody = null") >= 0,
    "intent 的 CF 分支 extraBody = null 不得回归破坏"
  );
}
console.log("  ✅ T12");

console.log("\n全部通过 ✅");
