/**
 * upstreamError 三盲区（硬超时 / llm-plan / runRecoverPlan）+ 客户端墙钟判定 —— 回归测试
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules。
 *   - mock KV（登录鉴权 + 模型库 + tier2 指针）⇒ 全内存，零生产写入
 *   - mock fetch（上游 500 / 上游 200）⇒ 不消耗任何上游配额
 *   - 端点接线用静态断言（读源码文本）⇒ 反向护栏「lib 写了但端点没接」时干净红
 *   - 判定逻辑用源码抽取真身执行（与前序 T10 对 packChatResult 的做法一致）⇒ 不是复制逻辑的假测试
 *
 * 用法：node scripts/agent/upstream-error-paths.test.mjs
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

const P_CHAT = path.resolve(ROOT, "agent/functions/api/llm-chat.js");
const P_PLAN = path.resolve(ROOT, "agent/functions/api/llm-plan.js");
const P_ASSIST = path.resolve(ROOT, "agent/public/ai-assist.js");
const P_HTML = path.resolve(ROOT, "index.html");
const P_TIER2 = path.resolve(ROOT, "agent/functions/lib/tier2-preference.js");

const SRC_CHAT = fs.readFileSync(P_CHAT, "utf8");
const SRC_PLAN = fs.readFileSync(P_PLAN, "utf8");
const SRC_ASSIST = fs.readFileSync(P_ASSIST, "utf8");
const SRC_HTML = fs.readFileSync(P_HTML, "utf8");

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

/* ================================================= T14 硬超时合成路径（补丁 a） */

console.log("T14 硬超时合成路径带 upstreamError（运行时，源码抽取真身）");
{
  // hardTimeoutResult 未导出 ⇒ 从源码抽取真身执行（不是复制逻辑的假测试）
  const hostSrc = extractFunction(SRC_CHAT, "upstreamHostOf");
  const hardSrc = extractFunction(SRC_CHAT, "hardTimeoutResult");
  const upstreamHostOf = new Function(hostSrc + "\nreturn upstreamHostOf;")();
  const hardTimeoutResult = new Function(
    "uiLang",
    hardSrc + "\nreturn hardTimeoutResult;"
  )("zh");

  // host 口径：真实上游 = target.baseUrl 的 host（与 openai-compat 同源）
  assert.equal(
    upstreamHostOf({ baseUrl: "https://llm.hzdv.net/v1" }),
    "llm.hzdv.net",
    "T14: host 必须是 target.baseUrl 的 host"
  );
  assert.equal(
    upstreamHostOf({ baseUrl: "https://openrouter.ai/api/v1" }),
    "openrouter.ai",
    "T14: host 口径对云端上游同样成立"
  );
  assert.equal(upstreamHostOf({}), "", "T14: URL 解析失败 ⇒ host 为空串（不抛）");
  assert.equal(upstreamHostOf(null), "", "T14: target 为 null ⇒ host 为空串（不抛）");
  assert.equal(upstreamHostOf({ baseUrl: "不是 URL" }), "", "T14: 非法 baseUrl ⇒ host 为空串（不抛）");

  const res = await hardTimeoutResult(14000, "llm.hzdv.net");
  assert.ok(res.upstreamError, "T14: 硬超时必须合成 upstreamError");
  assert.equal(res.upstreamError.kind, "timeout", "T14: kind 必须为 timeout");
  assert.equal(res.upstreamError.status, 0, "T14: status 必须为 0");
  assert.equal(res.upstreamError.body, "", "T14: body 必须为空串");
  assert.ok(
    !String(res.upstreamError.body).includes("超时"),
    "T14: body 禁写本地文案（上游从未返回过该串）"
  );
  assert.equal(res.upstreamError.host, "llm.hzdv.net", "T14: host 必须透传");

  // 既有行为一字未改 ⇒ 用户文案 / isQuotaError / 指针拨动均不变
  assert.ok(
    /生成硬超时/.test(String(res.error || "")),
    "T14: 既有 error 文案「生成硬超时」被改动"
  );
  assert.equal(res.status, 0, "T14: status 仍是 0");
  assert.equal(res.data, null, "T14: data 仍是 null");
  assert.equal(res.reply, "", "T14: reply 仍是空串");

  const { isQuotaError } = await import(pathToFileURL(P_TIER2).href);
  assert.equal(
    isQuotaError(res),
    false,
    "T14: 硬超时不得被判为额度错误（status=0 ⇒ 指针零拨动）"
  );
}
console.log("  ✅ T14");

/* ============================== T15 规划阶段 + 恢复链透传（补丁 b + 补丁 c） */

let PLAN_FAIL_BODY = null;
let PLAN_OK_BODY = null;

console.log("T15 规划阶段结构化上游错误出网（运行时，打真实 /api/llm-plan）");
{
  const ORIG_FETCH = globalThis.fetch;
  const putCalls = [];

  function makeKv() {
    return {
      async get(key) {
        if (key === "hzdv:llm_models_v1") {
          return JSON.stringify({
            models: [
              {
                id: "m1",
                modelId: "test-model",
                label: "Test",
                tier: 2,
                order: 0,
                baseUrl: "https://llm.hzdv.net/v1",
                apiKeyEnv: "TEST_KEY",
                enabled: true,
              },
            ],
            // t1m=true ⇒ 不触发 tier1 迁移 ⇒ 零 put
            t1m: true,
          });
        }
        // tier2 指针键 ⇒ null ⇒ 单候选 ⇒ 不 rotate（指针零写）
        return null;
      },
      async put(key, value) {
        putCalls.push({ key, value });
      },
      async getWithMetadata(key) {
        // M3：以现网 auth 实现为准（metadata.type=000000001 / status=1）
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
    return { dv_kv: makeKv(), TEST_KEY: "sk-test" };
  }

  function makeRequest(body) {
    return new Request("https://example.test/api/llm-plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const { onRequest: llmPlanOnRequest } = await import(pathToFileURL(P_PLAN).href);

  async function callPlan() {
    const res = await llmPlanOnRequest({
      request: makeRequest({
        phone: "13800000000",
        message: "帮我查一下今天的政策",
        lang: "zh",
        systemSettings: { llmRouteMode: 0 },
      }),
      env: makeEnv(),
    });
    assert.equal(res.status, 200, "T15: /api/llm-plan 应返回 200");
    return await res.json();
  }

  try {
    /* ① 上游 500 ⇒ 响应体必须带结构化 upstreamError */
    globalThis.fetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "upstream boom",
    });
    const body = await callPlan();
    PLAN_FAIL_BODY = body;

    assert.ok(
      body.upstreamError,
      "T15: 规划失败响应体必须带 upstreamError（旧实现无此键 ⇒ 本测试必红）"
    );
    assert.equal(body.upstreamError.status, 500, "T15: upstreamError.status 必须为 500");
    assert.equal(body.upstreamError.kind, "http", "T15: upstreamError.kind 必须为 http");
    assert.equal(
      body.upstreamError.host,
      "llm.hzdv.net",
      "T15: upstreamError.host 必须是真实上游 host"
    );
    assert.ok(
      String(body.upstreamError.body || "").includes("upstream boom"),
      "T15: upstreamError.body 必须含上游响应体原文，实际：" + body.upstreamError.body
    );
    assert.equal(body.upstreamStatus, 500, "T15: upstreamStatus 必须为 500");

    // D7：note 也要推（旧客户端也能看见）
    const noteLine = (body.notes || []).find((n) => /上游错误/.test(String(n)));
    assert.ok(noteLine, "T15: 规划失败必须推「上游错误：…」note");
    assert.ok(/HTTP 500/.test(noteLine), "T15: note 必须含 HTTP 500，实际：" + noteLine);
    assert.ok(/http/.test(noteLine), "T15: note 必须含 kind，实际：" + noteLine);
    assert.ok(
      /upstream boom/.test(noteLine),
      "T15: note 必须含上游原文片段，实际：" + noteLine
    );
    // 既有 note 一字不改（追加而非替换）
    assert.ok(
      (body.notes || []).some((n) => /规划模型错误/.test(String(n))),
      "T15: 既有「规划模型错误：」note 被删改"
    );
    // 既有行为不变：失败仍走 fallbackSteps 兜底
    assert.ok(
      Array.isArray(body.steps) && body.steps.length > 0,
      "T15: 上游失败仍须有兜底步骤"
    );
    assert.equal(body.fallback, true, "T15: 上游失败仍须标记 fallback");

    /* ② 上游 200 ⇒ 成功时响应体不含 upstreamError 键 */
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          choices: [
            {
              message: {
                content: '{"steps":[{"op":"generate","focus":"总结"}]}',
              },
            },
          ],
        }),
    });
    const okBody = await callPlan();
    PLAN_OK_BODY = okBody;
    assert.equal(okBody.success, true, "T15: 规划成功应 success=true");
    assert.ok(
      !("upstreamError" in okBody),
      "T15: 成功时响应体不得含 upstreamError 键（undefined ⇒ JSON 丢弃）"
    );
    assert.equal(okBody.upstreamStatus, 200, "T15: 成功时 upstreamStatus=200");
    assert.equal(okBody.fallback, false, "T15: 上游成功时不得走 fallback");

    /* ③ 零 KV 写入（指针零写 + 模型库零写） */
    assert.equal(
      putCalls.length,
      0,
      "T15: 测试期间不得写任何 KV（实际写：" + JSON.stringify(putCalls) + "）"
    );
  } finally {
    globalThis.fetch = ORIG_FETCH;
  }

  /* ④ 静态：恢复链 plan 失败分支必须透传 pj.upstreamError（补丁 c） */
  const nAssist = norm(SRC_ASSIST);
  assert.ok(
    nAssist.includes(norm("upstreamError: pj && pj.upstreamError")),
    "T15②: ai-assist.js 的 plan 失败分支未透传 pj.upstreamError（旧实现 ⇒ 必红）"
  );
  assert.ok(
    nAssist.includes(norm("upstreamStatus: pj && pj.upstreamStatus")),
    "T15②: ai-assist.js 的 plan 失败分支未透传 pj.upstreamStatus"
  );
}
console.log("  ✅ T15");

/* ===================== T16 plan 阶段 note 走同一 formatPipelineNote 管道 */

console.log("T16 规划 note 与其它阶段 note 同走一个渲染管道");
{
  const nAssist = norm(SRC_ASSIST);
  assert.ok(
    nAssist.includes(norm("mergeNotes(allNotes, pj.notes)")),
    "T16: 规划 notes 必须经 mergeNotes 合并进同一序列"
  );
  assert.ok(
    nAssist.includes(norm("formatPipelineNote({ notes: allNotes })")),
    "T16: 规划 notes 必须经 formatPipelineNote 渲染"
  );
  // 规划响应 notes 必须是数组（否则 mergeNotes 收不到）
  assert.ok(
    Array.isArray(PLAN_FAIL_BODY && PLAN_FAIL_BODY.notes),
    "T16: 规划响应的 notes 必须是数组"
  );
  assert.ok(
    Array.isArray(PLAN_OK_BODY && PLAN_OK_BODY.notes),
    "T16: 规划成功响应的 notes 也必须是数组"
  );
  // 规划 note 与其它 note 同容器 ⇒ 编号连续、无独立渲染分支
  const merged = [];
  for (const n of PLAN_FAIL_BODY.notes || []) if (!merged.includes(n)) merged.push(n);
  assert.ok(
    merged.length === (PLAN_FAIL_BODY.notes || []).length,
    "T16: 规划 notes 必须是可直接并入 allNotes 的平铺数组"
  );
}
console.log("  ✅ T16");

/* ======================== T17 客户端墙钟判定（D5-A + M1 兜底 + M2 条件化） */

console.log("T17 墙钟判定单测（kind 口径 + M1 裸 502 兜底）");
{
  const classifySrc = extractFunction(SRC_ASSIST, "classifyWallClock");
  const structSrc = extractFunction(SRC_ASSIST, "hasUpstreamStruct");
  const classifyWallClock = new Function(
    classifySrc + "\nreturn classifyWallClock;"
  )();
  const hasUpstreamStruct = new Function(
    structSrc + "\nreturn hasUpstreamStruct;"
  )();

  /* ① kind 非墙钟 ⇒ 不判墙（额度 429 / 上游 500 / 业务错） */
  assert.equal(
    classifyWallClock(
      {
        error: "Free usage limit reached",
        upstreamError: {
          host: "openrouter.ai",
          status: 429,
          body: "quota",
          kind: "http",
        },
      },
      502
    ),
    false,
    "T17: 额度 429（kind=http）不得判墙钟"
  );
  assert.equal(
    classifyWallClock(
      {
        error: "list is not iterable",
        upstreamError: {
          host: "openrouter.ai",
          status: 500,
          body: "boom",
          kind: "http",
        },
      },
      502
    ),
    false,
    "T17: 上游 500（kind=http）不得判墙钟"
  );
  assert.equal(
    classifyWallClock(
      {
        error: "业务错误",
        upstreamError: {
          host: "llm.hzdv.net",
          status: 200,
          body: "biz",
          kind: "business",
        },
      },
      502
    ),
    false,
    "T17: 业务错（kind=business）不得判墙钟"
  );
  assert.equal(
    classifyWallClock(
      {
        error: "流式错误帧",
        upstreamError: {
          host: "llm.hzdv.net",
          status: 200,
          body: "frame",
          kind: "stream_frame",
        },
      },
      502
    ),
    false,
    "T17: stream_frame 不得判墙钟"
  );

  /* ② kind ∈ {timeout, network} ⇒ 判墙 */
  assert.equal(
    classifyWallClock(
      {
        error: "",
        upstreamError: {
          host: "llm.hzdv.net",
          status: 0,
          body: "",
          kind: "timeout",
        },
      },
      502
    ),
    true,
    "T17: kind=timeout 必须判墙钟"
  );
  assert.equal(
    classifyWallClock(
      {
        error: "",
        upstreamError: {
          host: "llm.hzdv.net",
          status: 0,
          body: "",
          kind: "network",
        },
      },
      502
    ),
    true,
    "T17: kind=network 必须判墙钟"
  );

  /* ③ 硬超人文案 ⇒ 判墙（既有文案口径不变） */
  assert.equal(
    classifyWallClock({ error: "生成硬超时 14000ms（避免 CF HTML 502）" }, 502),
    true,
    "T17: 硬超人文案必须判墙钟"
  );
  assert.equal(
    classifyWallClock({ error: "Hard timeout 14000ms (avoid CF HTML 502)" }, 502),
    true,
    "T17: 英文硬超人文案必须判墙钟"
  );
  assert.equal(
    classifyWallClock(
      { error: "Cloudflare 网关超时/失败（HTTP 502）。本段是生成阶段（LLM）" },
      502
    ),
    true,
    "T17: Cloudflare 文案必须判墙钟"
  );
  assert.equal(
    classifyWallClock({ error: "gateway timeout" }, 200),
    true,
    "T17: gateway timeout 文案必须判墙钟"
  );

  /* ④ M1 兜底：无任何结构化信息 + HTTP 502/504/524 ⇒ 仍判墙 */
  assert.equal(
    classifyWallClock({ error: "something" }, 502),
    true,
    "T17(M1): 无字段 + HTTP 502 必须判墙钟（CF HTML 502 兜底）"
  );
  assert.equal(
    classifyWallClock({ error: "something" }, 504),
    true,
    "T17(M1): 无字段 + HTTP 504 必须判墙钟"
  );
  assert.equal(
    classifyWallClock({ error: "something" }, 524),
    true,
    "T17(M1): 无字段 + HTTP 524 必须判墙钟"
  );
  assert.equal(
    classifyWallClock({ error: "something" }, 200),
    false,
    "T17: 无字段 + HTTP 200 不得判墙钟"
  );

  /* ⑤ 显式 j.wallClockFail 最高优先 */
  assert.equal(
    classifyWallClock(
      {
        wallClockFail: true,
        upstreamError: { host: "x", status: 429, body: "q", kind: "http" },
      },
      200
    ),
    true,
    "T17: 显式 wallClockFail=true 最高优先"
  );

  /* ⑥ M2：结构化信息的判定（M2 条件化的前提） */
  assert.equal(
    hasUpstreamStruct({ upstreamError: { kind: "http", status: 429 } }),
    true,
    "T17(M2): 有 upstreamError ⇒ 视为带结构化上游信息"
  );
  assert.equal(
    hasUpstreamStruct({ upstreamError: { kind: "timeout" } }),
    true,
    "T17(M2): kind=timeout ⇒ 带结构化上游信息"
  );
  assert.equal(hasUpstreamStruct({}), false, "T17(M2): 无 upstreamError ⇒ 不带结构化信息");
  assert.equal(
    hasUpstreamStruct({ upstreamError: null }),
    false,
    "T17(M2): upstreamError=null ⇒ 不带结构化信息"
  );

  /* ⑦ M2 静态：强制赋值必须条件化（旧的无条件形态必红） */
  const nAssist = norm(SRC_ASSIST);
  assert.ok(
    nAssist.includes(norm("if (!cj.wallClockFail && !hasUpstreamStruct(cj)) {")),
    "T17(M2): 恢复链的强制 wallClockFail 必须条件化（仅无结构化信息时兜底）"
  );
  assert.ok(
    !nAssist.includes(norm("if (!cj.wallClockFail) { cj.wallClockFail = true;")),
    "T17(M2): 旧的无条件强制赋值形态不得复现"
  );
}
console.log("  ✅ T17");

/* ========================================== 戳纪律（补丁 F） */

console.log("T18 戳纪律（ai-assist.js 改了 ⇒ 戳必须 bump）");
{
  const m = SRC_HTML.match(/agent\/public\/ai-assist\.js\?v=([A-Za-z0-9._-]+)/);
  assert.ok(m, "T18: index.html 未找到 ai-assist.js 的戳");
  assert.notEqual(
    m[1],
    "20261209rc1",
    "T18: ai-assist.js 已变更 ⇒ 戳必须 bump（不得仍是 20261209rc1）"
  );
  assert.equal(m[1], "20261210rc2", "T18: 戳必须为 20261210rc2");
}
console.log("  ✅ T18");

console.log("");
console.log("✅ upstream-error-paths 全部通过（T14 / T15 / T16 / T17 / T18）");
