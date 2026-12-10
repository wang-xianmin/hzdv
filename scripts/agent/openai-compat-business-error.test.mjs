/**
 * openai-compat：HTTP 200 + data.error ⇒ upstreamError(kind=business) —— 回归测试
 *
 * 背景（承接 draft_coder_c793112ff3a4.md / debugger 976246ff8909 + 75c70eed94cc）：
 *   looksLikeBusinessError() 只认 data.code ⇒ 上游回 200 + {error:{message:"…"}}
 *   （provider 侧 JS 崩溃泄漏进响应体、无 code 字段）时业务错分支落空 ⇒ 落到
 *   { ok:true } ⇒ 返回体无 upstreamError ⇒ llm-chat packChatResult 丢 undefined 键
 *   ⇒ 响应体无结构化上游信息 ⇒ /api/llm-chat 502 ⇒ 客户端 classifyWallClock
 *   拿不到 ue.kind ⇒ M1 裸 502 兜底判墙钟 ⇒ 用户恒看「一次生成超时」。
 *
 * 本测试的形态覆盖（草案 §4.2 / §4.3）：
 *   T21 200 + {error:{message}}        —— 主形态（事故本体）
 *   T22 200 + {error:"字符串"}         —— 字符串形态
 *   T23 200 + {choices:[…]}            —— 正常回包，防误伤
 *   T24 200 + {code,error}             —— 既有业务错分支不得被抢走
 *   T25 200 + {error, choices} 并存    —— 防误伤闸
 *   T26 客户端墙钟翻转                 —— 抽取 ai-assist.js 真身 classifyWallClock
 *   T27 五护栏常数 + 落点唯一性 + 既有成功分支原文
 *   T28 额度指针语义三态               —— tier2-preference.js 真身 isQuotaError
 *
 * 纯逻辑 + 零外部依赖：不起 Pages、不联网、不需要 node_modules、不写 KV、不耗上游配额。
 *   - 上游响应：globalThis.fetch 打桩
 *   - 客户端判据 / 额度判据：从源码抽取**真身**执行（不是复制逻辑的假测试）
 *   - 护栏常数：md5 抽取配方**固化在本文件内**（见 blockMd5 注释）
 *
 * 反向护栏：HZDV_TEST_ROOT=<未打补丁的树> 时必须红（T21 断言 ok===false 直接失败）。
 *
 * 用法：node scripts/agent/openai-compat-business-error.test.mjs
 * 退出码：0 = 全绿；1 = 有断言失败（fail-fast，首红即定位点）
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.HZDV_TEST_ROOT
  ? path.resolve(process.env.HZDV_TEST_ROOT)
  : path.resolve(HERE, "../..");

const P_COMPAT = path.resolve(ROOT, "agent/functions/lib/openai-compat.js");
const P_ASSIST = path.resolve(ROOT, "agent/public/ai-assist.js");
const P_TIER2 = path.resolve(ROOT, "agent/functions/lib/tier2-preference.js");

const SRC_COMPAT = fs.readFileSync(P_COMPAT, "utf8");
const SRC_ASSIST = fs.readFileSync(P_ASSIST, "utf8");

const md5 = (s) =>
  crypto.createHash("md5").update(String(s), "utf8").digest("hex");

/* ====================================================== 工具：md5 抽取配方（固化） */

/**
 * 函数块抽取配方（**口径固化，不得改动**；与草案 §5.4.4 / debugger 复审口径一致）：
 *   ① src.indexOf(头)                       → 块起点
 *   ② src.indexOf("\n}", i)                 → 块内第一个「换行 + }」
 *   ③ src.slice(i, j + 2)                   → 含收尾 "}"
 *   ④ .replace(/\n+$/, "")                  → **strip 尾换行**
 * ⚠ 口径说明：带尾 NL 的 md5（UPSTREAM_ERROR_KINDS = 0b347c6f…）是**另一口径**，勿混用。
 *   本配方已在 5 种切法（indexOf+slice / 行范围 / 正则捕获 / awk 等价 / 统一 strip）
 *   上复现同一组常数，且 debugger 独立复现一致。
 */
function blockMd5(src, head) {
  const i = src.indexOf(head);
  assert.ok(i >= 0, "未找到块头：" + head);
  const j = src.indexOf("\n}", i);
  assert.ok(j >= 0, "块未闭合：" + head);
  return md5(src.slice(i, j + 2).replace(/\n+$/, ""));
}

/** UPSTREAM_ERROR_KINDS 数组字面量块的 md5（同样的 strip 尾换行口径） */
function kindsBlockMd5(src) {
  const i = src.indexOf("const UPSTREAM_ERROR_KINDS = [");
  assert.ok(i >= 0, "未找到 UPSTREAM_ERROR_KINDS");
  const j = src.indexOf("];", i);
  assert.ok(j >= 0, "UPSTREAM_ERROR_KINDS 未闭合");
  return md5(src.slice(i, j + 2).replace(/\n+$/, ""));
}

/* ============================================ 工具：源码抽取真身（跳过注释/字符串） */

/** 花括号配对：返回 src[openIdx] === "{" 的配对 "}" 下标（跳过注释/字符串/模板串）。 */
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

/* ====================================================== 工具：上游打桩（零外部依赖） */

const { chatCompletions } = await import(pathToFileURL(P_COMPAT).href);

/**
 * 打桩 fetch 后直调 chatCompletions。
 * ⚠ viaProxy 依赖：upstreamBaseUrl 与 upstreamApiKey **必须同时传**，
 *   否则 viaProxy=false ⇒ upstreamError.host 会落成代理 host（llm.hzdv.net）而不是
 *   真实云端上游 host（openrouter.ai）。见 debugger 复审 minor 第 5 条。
 */
async function chatWith(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const ORIG = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return text;
    },
  });
  try {
    return await chatCompletions({
      baseUrl: "https://llm.hzdv.net/v1",
      apiKey: "sk-local-placeholder",
      upstreamBaseUrl: "https://openrouter.ai/api/v1",
      upstreamApiKey: "sk-local-placeholder-upstream",
      model: "local-test-model",
      messages: [{ role: "user", content: "ping" }],
    });
  } finally {
    globalThis.fetch = ORIG;
  }
}

/* ================================================================ T21 主形态 */

console.log("T21 200 + {error:{message}} ⇒ upstreamError(business)");
{
  const r = await chatWith(200, { error: { message: "list is not iterable" } });

  assert.equal(r.ok, false, "T21: ok 必须为 false（不得当成成功）");
  assert.equal(r.status, 200, "T21: status 必须为 200（上游确实是 200）");
  assert.equal(
    r.error,
    "list is not iterable",
    "T21: error 必须取上游原文（extractUpstreamError）"
  );
  assert.ok(r.upstreamError, "T21: 必须产出 upstreamError（旧实现无此键 ⇒ 必红）");
  assert.equal(r.upstreamError.kind, "business", "T21: kind 必须为 business");
  assert.equal(r.upstreamError.status, 200, "T21: upstreamError.status 必须为 200");
  assert.equal(
    r.upstreamError.host,
    "openrouter.ai",
    "T21: upstreamError.host 必须是真实云端上游 host（依赖 viaProxy 打桩）"
  );
  assert.ok(
    String(r.upstreamError.body || "").includes("list is not iterable"),
    "T21: upstreamError.body 必须含上游响应体原文，实际：" + r.upstreamError.body
  );
  assert.ok(
    String(r.upstreamError.body || "").length <= 200,
    "T21: upstreamError.body 必须 ≤200 字符"
  );
  // M3 红线：body 禁写本地文案（上游从未返回过这些串 ⇒ 会制造新的溯源误导）
  for (const local of ["上游", "请求超时", "调用失败", "检查 Model ID", "墙钟"]) {
    assert.ok(
      !String(r.upstreamError.body || "").includes(local),
      "T21: upstreamError.body 禁含本地文案「" + local + "」"
    );
  }
  // data 必须原样透传（诊断信息不丢）
  assert.equal(
    r.data && r.data.error && r.data.error.message,
    "list is not iterable",
    "T21: data 必须原样透传给调用方"
  );
}
console.log("  ✅ T21");

/* ================================================================ T22 字符串形态 */

console.log("T22 200 + {error:\"字符串\"} ⇒ upstreamError(business)");
{
  const r = await chatWith(200, { error: "quota exhausted" });

  assert.equal(r.ok, false, "T22: ok 必须为 false");
  assert.equal(r.status, 200, "T22: status 必须为 200");
  assert.equal(r.error, "quota exhausted", "T22: error 必须取上游原文（字符串形态）");
  assert.ok(r.upstreamError, "T22: 必须产出 upstreamError");
  assert.equal(r.upstreamError.kind, "business", "T22: kind 必须为 business");
  assert.equal(r.upstreamError.status, 200, "T22: upstreamError.status 必须为 200");
  assert.ok(
    String(r.upstreamError.body || "").includes("quota exhausted"),
    "T22: upstreamError.body 必须含上游原文"
  );
  assert.ok(
    String(r.upstreamError.body || "").length <= 200,
    "T22: upstreamError.body 必须 ≤200 字符"
  );
}
console.log("  ✅ T22");

/* ============================================== T23 正常回包（防误伤，零回归） */

console.log("T23 200 + {choices:[…]} ⇒ 仍走成功分支（旧行为逐字不变）");
{
  const r = await chatWith(200, { choices: [{ message: { content: "你好" } }] });

  assert.equal(r.ok, true, "T23: 正常回包必须 ok=true（不得被新分支误伤）");
  assert.equal(r.error, undefined, "T23: 正常回包不得有 error");
  assert.equal(
    r.upstreamError,
    undefined,
    "T23: 正常回包不得有 upstreamError（旧行为逐字不变）"
  );
  assert.ok(
    r.data && Array.isArray(r.data.choices) && r.data.choices.length === 1,
    "T23: data.choices 必须完整透传"
  );
}
console.log("  ✅ T23");

/* ================================== T24 既有业务错分支不得被抢走（code 形态） */

console.log("T24 200 + {code,error} ⇒ 仍走既有业务错分支（行为不变）");
{
  const r = await chatWith(200, { code: "500", error: { message: "bad" } });

  assert.equal(r.ok, false, "T24: ok 必须为 false");
  assert.equal(r.error, "bad", "T24: error 必须取上游原文");
  assert.ok(r.upstreamError, "T24: 必须产出 upstreamError");
  assert.equal(r.upstreamError.kind, "business", "T24: kind 必须为 business");
  assert.equal(r.upstreamError.status, 200, "T24: upstreamError.status 必须为 200");
  assert.equal(
    r.upstreamError.host,
    "openrouter.ai",
    "T24: upstreamError.host 必须是真实云端上游 host"
  );
}
console.log("  ✅ T24");

/* ====================================== T25 防误伤闸：error 与 choices 并存不误伤 */

console.log("T25 200 + {error, choices} 并存 ⇒ 仍走成功分支（防误伤闸）");
{
  const r = await chatWith(200, {
    error: { message: "warn" },
    choices: [{ message: { content: "正常内容" } }],
  });

  assert.equal(
    r.ok,
    true,
    "T25: 上游同时回 error 与正常 choices 时不得误判为失败"
  );
  assert.equal(r.upstreamError, undefined, "T25: 不得产出 upstreamError");
}
console.log("  ✅ T25");

/* ================================ T26 客户端墙钟翻转（抽取 ai-assist.js 真身） */

console.log("T26 客户端墙钟判定翻转（抽取 ai-assist.js 真身 classifyWallClock）");
{
  const classifySrc = extractFunction(SRC_ASSIST, "classifyWallClock");
  const classifyWallClock = new Function(
    classifySrc + "\nreturn classifyWallClock;"
  )();

  /* ① 新形状（补丁后：带 upstreamError.kind=business）⇒ 必须不判墙钟 */
  const newShape = {
    error: "list is not iterable",
    upstreamError: {
      host: "openrouter.ai",
      status: 200,
      body: '{"error":{"message":"list is not iterable"}}',
      kind: "business",
    },
  };
  assert.equal(
    classifyWallClock(newShape, 502),
    false,
    "T26: 带 upstreamError.kind=business 时不得判墙钟（客户端零改动即翻转）"
  );

  /* ② 旧形状（补丁前：无 upstreamError，只有「上游返回空内容」文案）⇒ 判墙钟 */
  const oldShape = {
    error:
      "上游返回空内容（检查 Model ID「x」、baseUrl「y」、密钥环境变量「z」是否匹配该厂商）",
  };
  assert.equal(
    classifyWallClock(oldShape, 502),
    true,
    "T26: 补丁前的形状（无 upstreamError）会被 M1 裸 502 兜底判成墙钟"
  );

  /* ③ 对照：M1 兜底确实只在「无结构化信息」时才生效 */
  assert.equal(
    classifyWallClock({ error: "list is not iterable" }, 502),
    true,
    "T26: 无 upstreamError 时裸 502 仍判墙钟（M1 兜底未失效）"
  );
  assert.equal(
    classifyWallClock(
      {
        error: "list is not iterable",
        upstreamError: { host: "openrouter.ai", status: 200, body: "x", kind: "business" },
      },
      502
    ),
    false,
    "T26: 有 kind=business 时不得判墙钟"
  );
}
console.log("  ✅ T26");

/* ========================== T27 护栏常数（本体未改 / kind 未新增 / 落点唯一） */

console.log("T27 护栏常数（本体未改 + kind 未新增 + 落点唯一 + 既有成功分支原文）");
{
  const GUARDS = [
    [
      "looksLikeBusinessError",
      "function looksLikeBusinessError(data) {",
      "e4ac07960a184cf125af273d2b40e7c2",
    ],
    [
      "buildUpstreamError",
      "function buildUpstreamError({ host, status, body, kind } = {}) {",
      "59a50ef63de3ac3d6bfd1013772eaeb2",
    ],
    [
      "extractUpstreamError",
      "export function extractUpstreamError(data, httpStatus) {",
      "5869c4c4c7a18006624550d89abda16f",
    ],
    [
      "upstreamErrorHost",
      "function upstreamErrorHost(url, viaProxy, upstreamBaseUrl) {",
      "9582248853e6b39188ef59f515ec43b1",
    ],
  ];
  for (const [name, head, want] of GUARDS) {
    assert.equal(
      blockMd5(SRC_COMPAT, head),
      want,
      "T27: " + name + " 的块 md5 变了（本体必须一字不改）"
    );
  }

  /* ⑤ kind 白名单未新增（复用既有 "business"） */
  assert.equal(
    kindsBlockMd5(SRC_COMPAT),
    "72aaba2aa5f84629974f44f1d255178a",
    "T27: UPSTREAM_ERROR_KINDS 白名单被改（不得新增 kind）"
  );
  assert.ok(
    SRC_COMPAT.includes('"business"'),
    "T27: UPSTREAM_ERROR_KINDS 必须仍含既有 business"
  );

  /* ⑥ 新分支落点唯一（不得出现第二处同判据） */
  const GUARD_COND = "data && data.error && !extractAssistantText(data)";
  const occurrences = SRC_COMPAT.split(GUARD_COND).length - 1;
  assert.equal(
    occurrences,
    1,
    "T27: 新分支判据「" + GUARD_COND + "」在文件中必须唯一在位（实际 " + occurrences + " 处）"
  );

  /* ⑦ 既有成功分支原文逐字保留（本次只增不改，0 删除） */
  assert.ok(
    SRC_COMPAT.includes("return { ok: true, status: res.status, data, latencyMs };"),
    "T27: 既有成功分支原文被改动（本次补丁必须 0 删除）"
  );

  /* ⑧ 新分支必须落在既有业务错分支**之后**（200 + {code,error} 才不被抢走） */
  const iBiz = SRC_COMPAT.indexOf("if (looksLikeBusinessError(data)) {");
  const iNew = SRC_COMPAT.indexOf(GUARD_COND);
  const iOk = SRC_COMPAT.indexOf(
    "return { ok: true, status: res.status, data, latencyMs };"
  );
  assert.ok(iBiz >= 0, "T27: 未找到既有业务错分支");
  assert.ok(iNew > iBiz, "T27: 新分支必须落在既有业务错分支之后");
  assert.ok(iOk > iNew, "T27: 新分支必须落在成功 return 之前");
}
console.log("  ✅ T27");

/* ============================ T28 额度指针语义（tier2-preference.js 真身判定） */

console.log("T28 额度指针语义三态（抽取 tier2-preference.js 真身 isQuotaError）");
{
  const { isQuotaError } = await import(pathToFileURL(P_TIER2).href);

  /* ① 额度类 200 + {error} ⇒ 补丁后 isQuotaError 为 true（指针会拨动） */
  const quotaRes = await chatWith(200, { error: { message: "insufficient_quota" } });
  assert.equal(quotaRes.ok, false, "T28①: ok 必须为 false");
  assert.equal(
    isQuotaError(quotaRes),
    true,
    "T28①: 200 + 额度类 error 的 isQuotaError 必须为 true（补丁前恒 false ⇒ 本测试必红）"
  );

  /* ② 本次事故形态 ⇒ 不拨指针 */
  const bizRes = await chatWith(200, { error: { message: "list is not iterable" } });
  assert.equal(
    isQuotaError(bizRes),
    false,
    "T28②: 200 + 非额度类 business error 的 isQuotaError 必须为 false（指针零拨动）"
  );

  /* ③ 正常回包 ⇒ 不拨指针（零回归） */
  const okRes = await chatWith(200, { choices: [{ message: { content: "你好" } }] });
  assert.equal(
    isQuotaError(okRes),
    false,
    "T28③: 正常 200 回包的 isQuotaError 必须为 false（零回归）"
  );
}
console.log("  ✅ T28");

console.log("");
console.log(
  "✅ openai-compat-business-error 全部通过（T21 / T22 / T23 / T24 / T25 / T26 / T27 / T28）"
);
