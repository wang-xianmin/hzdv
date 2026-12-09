/**
 * 意图笔记分支互斥 / 客户端禁伪造 intent / upstreamError 可观测性 —— 回归测试
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules。
 *   - mock fetch（openai-compat 同步/流式 500 / 429 业务错 / AbortError / 代理链路）
 *   - mock KV（/api/llm-intent 的登录鉴权）
 *   - 端点接线用静态断言（读源码文本）⇒ 反向护栏「lib 写了但端点没接」时干净红
 *   - T1 按 M5 给定实现口径（花括号配对取行区间 / 区间内命中 / 区间外零命中 / 判据唯一）
 *
 * 用法：node scripts/agent/llm-intent-notes.test.mjs
 *   （反向护栏可用 HZDV_TEST_ROOT=<临时树> 指定被还原成旧实现的树）
 * 退出码：0 = 全绿；1 = 有断言失败（fail-fast，首红即定位点）
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.HZDV_TEST_ROOT
  ? path.resolve(process.env.HZDV_TEST_ROOT)
  : path.resolve(HERE, "../..");

const P_INTENT = path.resolve(ROOT, "agent/functions/api/llm-intent.js");
const P_CHAT = path.resolve(ROOT, "agent/functions/api/llm-chat.js");
const P_COMPAT = path.resolve(ROOT, "agent/functions/lib/openai-compat.js");
const P_AI = path.resolve(ROOT, "agent/public/ai-assist.js");
const P_HTML = path.resolve(ROOT, "index.html");

const SRC_INTENT = fs.readFileSync(P_INTENT, "utf8");
const SRC_CHAT = fs.readFileSync(P_CHAT, "utf8");
const SRC_AI = fs.readFileSync(P_AI, "utf8");
const SRC_HTML = fs.readFileSync(P_HTML, "utf8");

const { chatCompletions, chatCompletionsStream } = await import(
  pathToFileURL(P_COMPAT).href
);
const { onRequest: llmIntentOnRequest } = await import(
  pathToFileURL(P_INTENT).href
);

/* ================================================================= 源码工具 */

/** 归一化空白（用于忽略缩进差异的行级锚点断言） */
function norm(s) {
  return String(s || "").replace(/\s+/g, " ").trim();
}

/**
 * 花括号配对：返回 src[openIdx] === "{" 的配对 "}" 下标。
 * 跳过行注释 / 块注释 / 单双引号字符串 / 模板串（${} 内按深度近似跳过）。
 */
function scanBlockEnd(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (c === "`") {
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "`") {
          i++;
          break;
        }
        if (src[i] === "$" && src[i + 1] === "{") {
          let d = 1;
          i += 2;
          while (i < src.length && d > 0) {
            if (src[i] === "{") d++;
            else if (src[i] === "}") d--;
            i++;
          }
          continue;
        }
        i++;
      }
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

/** 源码下标 ⇒ 1 基行号 */
function lineOf(src, idx) {
  let n = 1;
  for (let i = 0; i < idx; i++) if (src[i] === "\n") n++;
  return n;
}

/** 提取 `function name(...) { ... }` 的完整源码（含签名） */
function extractFunction(src, name) {
  const re = new RegExp("function\\s+" + name + "\\s*\\(");
  const m = re.exec(src);
  assert.ok(m, "未找到函数 " + name);
  const openIdx = src.indexOf("{", m.index);
  assert.ok(openIdx > 0, "未找到函数 " + name + " 的 {");
  const closeIdx = scanBlockEnd(src, openIdx);
  assert.ok(closeIdx > 0, "函数 " + name + " 的花括号未配对");
  return src.slice(m.index, closeIdx + 1);
}

/** 去掉注释（保留字符串内容）——用于「代码不得依赖某变量」类断言 */
function stripComments(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      out += c;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          out += src[i] + (src[i + 1] || "");
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/* ===================================================== T1 笔记互斥（静态） */

console.log("T1 笔记分支互斥（静态，按 M5 实现口径）");
{
  const DONE = ["意图完成", "intent done"];
  const DEGRADE = ["意图不可用", "Intent unavailable"];

  // ① 判据唯一：`if (intent.tier)` 全文必须只命中 1 次
  const hits = [];
  let probe = 0;
  for (;;) {
    const k = SRC_INTENT.indexOf("if (intent.tier)", probe);
    if (k < 0) break;
    hits.push(k);
    probe = k + 1;
  }
  assert.equal(
    hits.length,
    1,
    "T1: `if (intent.tier)` 必须全文唯一（判据唯一，杜绝两处 if 判据漂移），实际命中 " +
      hits.length
  );

  // ② 花括号配对取成功分支行区间
  const ifIdx = hits[0];
  const openIdx = SRC_INTENT.indexOf("{", ifIdx);
  assert.ok(openIdx > 0, "T1: 未找到成功分支的 {");
  const closeIdx = scanBlockEnd(SRC_INTENT, openIdx);
  assert.ok(closeIdx > 0, "T1: 成功分支花括号未配对");
  const ifLine = lineOf(SRC_INTENT, openIdx);
  const closeLine = lineOf(SRC_INTENT, closeIdx);

  // ③ 花括号配对取 else 分支行区间
  const elseIdx = SRC_INTENT.indexOf("else", closeIdx);
  assert.ok(
    elseIdx > 0 && elseIdx - closeIdx < 40,
    "T1: 成功分支之后未找到 else 分支"
  );
  const elseOpen = SRC_INTENT.indexOf("{", elseIdx);
  const elseClose = scanBlockEnd(SRC_INTENT, elseOpen);
  assert.ok(elseClose > 0, "T1: else 分支花括号未配对");
  const elseLine = lineOf(SRC_INTENT, elseOpen);
  const elseCloseLine = lineOf(SRC_INTENT, elseClose);

  const lines = SRC_INTENT.split("\n");
  const inIf = (ln) => ln >= ifLine && ln <= closeLine;
  const inElse = (ln) => ln >= elseLine && ln <= elseCloseLine;

  // ④ 区间内至少命中一处「意图完成 / intent done」
  let hitIn = 0;
  lines.forEach((t, i) => {
    if (inIf(i + 1) && DONE.some((d) => t.includes(d))) hitIn++;
  });
  assert.ok(
    hitIn >= 1,
    "T1: 成功分支区间（行 " + ifLine + "-" + closeLine + "）内必须命中「意图完成」/「intent done」"
  );

  // ⑤ 区间外零命中（旧实现的无条件 push 必红 ⇒ 断言非恒真）
  const outside = [];
  lines.forEach((t, i) => {
    if (!inIf(i + 1) && DONE.some((d) => t.includes(d))) outside.push(i + 1);
  });
  assert.deepEqual(
    outside,
    [],
    "T1: 成功分支区间之外零命中「意图完成」/「intent done」，实际命中行：" + outside.join(",")
  );

  // ⑥ else 分支内命中降级句
  let hitDegrade = 0;
  lines.forEach((t, i) => {
    if (inElse(i + 1) && DEGRADE.some((d) => t.includes(d))) hitDegrade++;
  });
  assert.ok(
    hitDegrade >= 1,
    "T1: else 分支区间（行 " + elseLine + "-" + elseCloseLine + "）内必须命中降级句「意图不可用」"
  );

  // ⑦ else 分支内不得出现「意图完成」
  const elseDone = [];
  lines.forEach((t, i) => {
    if (inElse(i + 1) && DONE.some((d) => t.includes(d))) elseDone.push(i + 1);
  });
  assert.deepEqual(elseDone, [], "T1: else 分支内不得出现「意图完成」");
}
console.log("  ✅ T1");

/* ================================================= T2 笔记互斥（运行时） */

console.log("T2 笔记互斥（运行时，走真实 /api/llm-intent handler）");
{
  const ORIG_FETCH = globalThis.fetch;

  function makeKv() {
    return {
      async get() {
        return null;
      },
      async put() {},
      async getWithMetadata(key) {
        if (key === "phone:13800000000") {
          return {
            value: JSON.stringify({
              value: { g_role: 0 },
              metadata: { type: "000000001", status: 1 },
            }),
            metadata: { type: "000000001", status: 1 },
          };
        }
        return null;
      },
    };
  }

  function makeEnv() {
    return {
      dv_kv: makeKv(),
      INTENT_SERVICE_URL: "https://intent.test.invalid/v1",
      INTENT_API_KEY: "sk-intent-test",
    };
  }

  function makeRequest(body) {
    return new Request("https://example.test/api/llm-intent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  async function callIntent() {
    const res = await llmIntentOnRequest({
      request: makeRequest({
        phone: "13800000000",
        message: "你好",
        lang: "zh",
        systemSettings: { llmRouteMode: 0 },
      }),
      env: makeEnv(),
    });
    assert.equal(res.status, 200, "T2: /api/llm-intent 应返回 200");
    const j = await res.json();
    assert.ok(Array.isArray(j.notes), "T2: 响应必须含 notes 数组");
    return j.notes;
  }

  try {
    // ① 分类器失败 ⇒ notes 含「意图失败」+「意图不可用」，且**不含**「意图完成」
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "intent upstream boom",
    });
    const failNotes = await callIntent();
    const failText = failNotes.join("\n");
    assert.ok(
      failText.includes("意图失败"),
      "T2: 意图失败时 notes 必须含「意图失败」，实际：" + failText
    );
    assert.ok(
      failText.includes("意图不可用"),
      "T2: 意图失败时 notes 必须含降级句「意图不可用」，实际：" + failText
    );
    assert.ok(
      !failText.includes("意图完成"),
      "T2: 意图失败时 notes 不得含「意图完成」（假报），实际：" + failText
    );

    // ② 分类器成功 ⇒ notes 含「意图完成」，且**不含**「意图失败」
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "tier2" } }] }),
    });
    const okNotes = await callIntent();
    const okText = okNotes.join("\n");
    assert.ok(
      okText.includes("意图完成"),
      "T2: 意图成功时 notes 必须含「意图完成」，实际：" + okText
    );
    assert.ok(
      !okText.includes("意图失败"),
      "T2: 意图成功时 notes 不得含「意图失败」，实际：" + okText
    );
  } finally {
    globalThis.fetch = ORIG_FETCH;
  }
}
console.log("  ✅ T2");

/* ================================== T3 客户端伪造字面量清除（静态） */

console.log("T3 客户端伪造 intent 字面量清除（静态）");
{
  assert.ok(
    !SRC_AI.includes("{ tier: 2, web: true }"),
    "T3: ai-assist.js 仍存在伪造字面量 { tier: 2, web: true }"
  );
  assert.ok(
    !SRC_AI.includes("{ tier: 1, web:"),
    "T3: ai-assist.js 仍存在伪造字面量 { tier: 1, web: ... }"
  );
  assert.ok(
    !SRC_AI.includes("intentDegraded"),
    "T3: 不得引入 intentDegraded 字段（D2-B 已否决）"
  );
}
console.log("  ✅ T3");

/* ==================================== T4 客户端透传语义（静态） */

console.log("T4 客户端 intent 透传语义（静态）");
{
  const recoverSrc = extractFunction(SRC_AI, "runRecoverPlan");
  assert.ok(
    recoverSrc.includes("var intentObj = ctx.intentObj || null;"),
    "T4: runRecoverPlan 头必须允许 intentObj 为 null"
  );
  assert.ok(
    !SRC_AI.includes("intent: intentObj ||"),
    "T4: 全文不得存在 `intent: intentObj ||` 兜底伪造"
  );
  const occ = recoverSrc.match(/intent:\s*intentObj[^\n]*/g) || [];
  assert.ok(
    occ.length >= 2,
    "T4: runRecoverPlan 内至少两处 intent 透传（websearch / generate），实际 " + occ.length
  );
  for (const o of occ) {
    assert.ok(
      !o.includes("||"),
      "T4: runRecoverPlan 内 intent 不得带 || 兜底：" + o.trim()
    );
  }
  assert.ok(
    recoverSrc.includes('postJson("/api/llm-websearch"'),
    "T4: runRecoverPlan 缺 websearch 步"
  );
  assert.ok(
    recoverSrc.includes("postLlmChatStream("),
    "T4: runRecoverPlan 缺 generate 步"
  );
}
console.log("  ✅ T4");

/* ================================ T5–T9 upstreamError 形状（运行时） */

console.log("T5–T9 upstreamError 形状（运行时，mock fetch）");
{
  const ORIG_FETCH = globalThis.fetch;
  const ARGS = {
    baseUrl: "https://llm.hzdv.net/v1",
    apiKey: "sk-test",
    model: "m-test",
    messages: [{ role: "user", content: "hi" }],
  };

  try {
    // T5 同步 HTTP 500
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "E".repeat(500),
    });
    const r5 = await chatCompletions(ARGS);
    assert.ok(r5.upstreamError, "T5: 同步 500 必须带 upstreamError");
    assert.equal(r5.upstreamError.status, 500, "T5: status 必须是 500");
    assert.equal(r5.upstreamError.kind, "http", "T5: kind 必须是 http");
    assert.equal(r5.upstreamError.host, "llm.hzdv.net", "T5: 直连链路 host 必须是请求 host");
    assert.ok(
      r5.upstreamError.body.length <= 200,
      "T5: body 必须 ≤200 字符，实际 " + r5.upstreamError.body.length
    );
    assert.equal(
      r5.upstreamError.body.length,
      200,
      "T5: 500 字符响应体应被截到 200"
    );

    // T6 同步 HTTP 200 业务错
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ code: "x", message: "insufficient_quota" }),
    });
    const r6 = await chatCompletions(ARGS);
    assert.ok(r6.upstreamError, "T6: 业务错必须带 upstreamError");
    assert.equal(r6.upstreamError.status, 200, "T6: 业务错沿用 HTTP 状态 200");
    assert.equal(r6.upstreamError.kind, "business", "T6: kind 必须是 business");
    assert.ok(
      r6.upstreamError.body.includes("insufficient_quota"),
      "T6: body 必须含上游原文 insufficient_quota"
    );
    assert.ok(
      r6.upstreamError.body.length <= 200,
      "T6: body 必须 ≤200 字符"
    );

    // T7 流式 HTTP 500
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "stream boom",
    });
    const r7 = await chatCompletionsStream(ARGS);
    assert.ok(r7.upstreamError, "T7: 流式 500 必须带 upstreamError");
    assert.equal(r7.upstreamError.status, 500, "T7: status 必须是 500");
    assert.equal(r7.upstreamError.kind, "http", "T7: kind 必须是 http");
    assert.ok(
      r7.upstreamError.body.includes("stream boom"),
      "T7: body 必须是上游响应体摘要"
    );

    // T7b 流式 SSE 内嵌错误帧 ⇒ kind = stream_frame
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      body: {
        getReader() {
          const chunks = [
            'data: {"error":{"message":"quota exceeded upstream","status":429}}\n\n',
            "data: [DONE]\n\n",
          ];
          let i = 0;
          return {
            async read() {
              if (i >= chunks.length) return { done: true, value: undefined };
              const enc = new TextEncoder().encode(chunks[i++]);
              return { done: false, value: enc };
            },
          };
        },
      },
    });
    const r7b = await chatCompletionsStream(ARGS);
    assert.ok(r7b.upstreamError, "T7b: SSE 错误帧必须带 upstreamError");
    assert.equal(r7b.upstreamError.kind, "stream_frame", "T7b: kind 必须是 stream_frame");
    assert.equal(r7b.upstreamError.status, 429, "T7b: status 取错误帧 status");
    assert.ok(
      r7b.upstreamError.body.includes("quota exceeded upstream"),
      "T7b: body 必须是上游原文"
    );

    // T8 AbortError（本地超时）⇒ kind=timeout、status=0、body=""
    const abortErr = new Error("The operation was aborted");
    abortErr.name = "AbortError";
    globalThis.fetch = async () => {
      throw abortErr;
    };
    const r8 = await chatCompletions(ARGS);
    assert.ok(r8.upstreamError, "T8: AbortError 必须带 upstreamError");
    assert.equal(r8.upstreamError.status, 0, "T8: 网络/超时 status 必须是 0");
    assert.equal(r8.upstreamError.kind, "timeout", "T8: kind 必须是 timeout");
    assert.equal(
      r8.upstreamError.body,
      "",
      "T8: 超时 body 必须是空串（M3 红线：不得写本地文案）"
    );
    assert.ok(
      !/超时|请求/.test(r8.upstreamError.body),
      "T8: body 不得含本地文案"
    );

    // T8b 网络异常（非 AbortError）⇒ kind=network、body=""
    globalThis.fetch = async () => {
      throw new Error("ECONNREFUSED");
    };
    const r8b = await chatCompletions(ARGS);
    assert.equal(r8b.upstreamError.kind, "network", "T8b: kind 必须是 network");
    assert.equal(r8b.upstreamError.status, 0, "T8b: status 必须是 0");
    assert.equal(r8b.upstreamError.body, "", "T8b: body 必须是空串");

    // T9 代理链路 ⇒ host 取真实云端上游（不是 proxy 主机）
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "proxy upstream boom",
    });
    const r9 = await chatCompletions({
      ...ARGS,
      upstreamBaseUrl: "https://openrouter.ai/v1",
      upstreamApiKey: "sk-upstream",
    });
    assert.ok(r9.upstreamError, "T9: 代理链路 500 必须带 upstreamError");
    assert.equal(
      r9.upstreamError.host,
      "openrouter.ai",
      "T9: 代理链路 host 必须是真实云端上游 openrouter.ai"
    );
    assert.notEqual(
      r9.upstreamError.host,
      "llm.hzdv.net",
      "T9: 代理链路不得把 host 标成 proxy 主机"
    );
    assert.equal(r9.upstreamError.kind, "http", "T9: kind 必须是 http");
  } finally {
    globalThis.fetch = ORIG_FETCH;
  }
}
console.log("  ✅ T5 / T6 / T7 / T7b / T8 / T8b / T9");

/* ============================ T10 packChatResult 透传（运行时，源码抽取） */

console.log("T10 packChatResult 透传 upstreamError（运行时）");
{
  // packChatResult 未导出 ⇒ 从源码抽取真身执行（不是复制逻辑的假测试）
  const modelMetaSrc = extractFunction(SRC_CHAT, "modelMeta");
  const packSrc = extractFunction(SRC_CHAT, "packChatResult");
  const packChatResult = new Function(
    modelMetaSrc + "\n" + packSrc + "\nreturn packChatResult;"
  )();

  const failPack = packChatResult(
    {
      ok: false,
      status: 429,
      data: { error: "boom" },
      latencyMs: 12,
      error: "boom",
      upstreamError: {
        host: "openrouter.ai",
        status: 429,
        body: "Free usage limit reached",
        kind: "http",
      },
    },
    { id: "m-1" },
    "vps",
    {}
  );
  assert.ok(failPack.upstreamError, "T10: 失败 result 必须透传 upstreamError");
  assert.equal(failPack.upstreamError.host, "openrouter.ai");
  assert.equal(failPack.upstreamError.status, 429);
  assert.equal(failPack.upstreamError.kind, "http");

  const okPack = packChatResult(
    { ok: true, reply: "hi", latencyMs: 5, status: 200, data: {} },
    { id: "m-1" },
    "vps",
    {}
  );
  assert.equal(
    okPack.upstreamError,
    undefined,
    "T10: 成功 result 的 upstreamError 必须是 undefined"
  );
  const wire = JSON.parse(JSON.stringify(okPack));
  assert.ok(
    !("upstreamError" in wire),
    "T10: 成功时序列化结果不得含 upstreamError 键（旧客户端零感知）"
  );
  assert.ok(
    "upstreamError" in failPack,
    "T10: 失败时必须保留 upstreamError 键"
  );
}
console.log("  ✅ T10");

/* ============================ T11 客户端细节行（仅静态断言） */

console.log("T11 客户端上游错误展示（仅静态断言；运行时证据靠 live 验收）");
{
  const ueIdx = SRC_AI.indexOf("var ue = j.upstreamError;");
  assert.ok(ueIdx > 0, "T11: ai-assist.js 必须消费 upstreamError");
  const wallIdx = SRC_AI.indexOf("var wall = isWallClockFail(pack)");
  assert.ok(wallIdx > 0, "T11: 未找到 wall 判定行");
  assert.ok(
    ueIdx < wallIdx,
    "T11: 上游错误分支必须不受 wall 门槛约束（额度类 429 也要能显示）"
  );
  const ueBlock = SRC_AI.slice(ueIdx, wallIdx);
  const ueCode = stripComments(ueBlock);
  assert.ok(
    !/\bwall\b/.test(ueCode),
    "T11: 上游错误分支代码不得依赖 wall"
  );
  assert.ok(
    /wantPipelineTrace\(\)/.test(ueCode),
    "T11: 上游错误分支仍受 wantPipelineTrace() 约束（D6=A）"
  );
  for (const k of ["http", "business", "network", "timeout", "stream_frame"]) {
    assert.ok(
      ueCode.includes('"' + k + '"'),
      "T11: kind 白名单必须含 " + k
    );
  }
  for (const f of ["ue.host", "ue.status", "ue.kind", "ue.body"]) {
    assert.ok(ueCode.includes(f), "T11: 上游错误展示必须包含 " + f);
  }
  assert.ok(
    /String\(ue\.body\)\.slice\(0, 200\)/.test(ueCode),
    "T11: 客户端必须再截断 body 至 ≤200"
  );
}
console.log("  ✅ T11");

/* ================================================= T12 戳纪律 */

console.log("T12 戳纪律");
{
  const m = SRC_HTML.match(/agent\/public\/ai-assist\.js\?v=([A-Za-z0-9._-]+)/);
  assert.ok(m, "T12: index.html 未找到 ai-assist.js 的戳");
  assert.notEqual(
    m[1],
    "20261008mem1",
    "T12: ai-assist.js 已变更 ⇒ 戳必须 bump（不得仍是 20261008mem1）"
  );
  assert.equal(m[1], "20261209rc1", "T12: 戳必须为 20261209rc1");
}
console.log("  ✅ T12");

/* ================== T13 B 项安全前提的行级保险丝（字未改） */

console.log("T13 B 项安全前提的行级保险丝");
{
  const nChat = norm(SRC_CHAT);
  assert.ok(
    nChat.includes(norm("let routeTier = intent.tier || 0;")),
    "T13: llm-chat.js 的 `routeTier = intent.tier || 0` 被改动（客户端 intent:null 透传的安全前提）"
  );
  assert.equal(
    SRC_CHAT.split("let routeTier = intent.tier || 0;").length - 1,
    1,
    "T13: routeTier 锚点必须唯一"
  );
  assert.ok(
    nChat.includes(norm('body.intent && typeof body.intent === "object"')),
    "T13: llm-chat.js 的 `typeof body.intent === \"object\"` 守卫被改动"
  );
  const guardBlock = [
    "body.intent && typeof body.intent === \"object\"",
    "? body.intent",
    ": {",
    "tier: null,",
    "catalog: false,",
    "web: false,",
    "latencyMs: 0,",
    "error: null,",
    "raw: \"\",",
    "};",
  ].join("\n");
  assert.ok(
    nChat.includes(norm(guardBlock)),
    "T13: llm-chat.js 的 intent 归一化守卫块被改动"
  );
  assert.ok(
    nChat.includes(norm("const provided =")),
    "T13: llm-chat.js 的 provided 归一化逻辑被改动"
  );
}
console.log("  ✅ T13");

console.log("\n✅ 全部通过：T1–T13（llm-intent-notes）");
