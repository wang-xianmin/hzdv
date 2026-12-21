import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  shouldContextualizeQuestion,
  buildQuestionContextMessages,
  parseContextualQuestionOutput,
  contextualizeQuestion,
} from "../../functions/lib/chat-question-context.js";
import { runChatAutoQaTransfer } from "../../functions/lib/chat-auto-qa.js";
import {
  updateUserMessageContent,
  updateConversationTitleIfMatch,
  listRecentMessages,
} from "../../functions/lib/agent-chat-store.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");
const HF_HIST = [
  { role: "user", content: "Hugging Face是一家什么样的公司" },
  { role: "assistant", content: "Hugging Face 是 AI 公司与开源社区。" },
];

// ---------- shouldContextualizeQuestion 矩阵 ----------
assert.equal(shouldContextualizeQuestion("上面有免费的模型吗", HF_HIST), true);
assert.equal(
  shouldContextualizeQuestion("这些免费模型，直接注册个账号，能免费API调用吗", HF_HIST),
  true
);
assert.equal(shouldContextualizeQuestion("它支持免费API吗", HF_HIST), true);
assert.equal(
  shouldContextualizeQuestion("Does it support free API calls?", HF_HIST),
  true
);
assert.equal(shouldContextualizeQuestion("OpenAI 的模型价格是多少？", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("你们有什么产品？", HF_HIST), false);
assert.equal(
  shouldContextualizeQuestion("Hugging Face 上有没有免费的模型？", HF_HIST),
  false
);
assert.equal(shouldContextualizeQuestion("上面有免费的模型吗", []), false);
assert.equal(shouldContextualizeQuestion("上面有免费的模型吗", null), false);
assert.equal(shouldContextualizeQuestion("", HF_HIST), false);
// 完整短句/品牌开头自带主语：不送改写（删除短问句一律 true 后）
assert.equal(shouldContextualizeQuestion("OpenAI pricing", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("Hugging Face API", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("今天天气怎么样", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("怎么保修", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("华为的模型价格是多少", HF_HIST), false);
// 独立 AI/英文模型词历史下的显式追问仍 true（品牌名不在历史里）
assert.equal(
  shouldContextualizeQuestion("你能举2个例子吗?", [
    { role: "user", content: "聊聊 AI 吧" },
  ]),
  true
);
assert.equal(
  shouldContextualizeQuestion("Give me 2 examples", [
    { role: "user", content: "What free models are available?" },
  ]),
  true
);
// 站内/公司保护优先于追问形态（带站内词的完整问句不改写）
for (const q of [
  "这些产品你们有吗",
  "有没有你们的产品",
  "可以介绍一下你们的产品吗",
  "能报修吗",
  "有没有系统集成的例子",
]) {
  assert.equal(shouldContextualizeQuestion(q, HF_HIST), false, q);
}
// 省略主语短追问（无代词开头词时靠省略形态仍进改写）
assert.equal(shouldContextualizeQuestion("有免费的吗", HF_HIST), true);
assert.equal(shouldContextualizeQuestion("支持中文吗", HF_HIST), true);
// 强外部指代优先于站内泛词信号（它/上面 + 产品/售后仍按上文改写）
assert.equal(shouldContextualizeQuestion("它有哪些产品", HF_HIST), true);
assert.equal(shouldContextualizeQuestion("上面有什么售后", HF_HIST), true);
// 能/可以 开头不再视为追问（完整新请求不送改写）
assert.equal(shouldContextualizeQuestion("能帮我写个Python吗", HF_HIST), false);
assert.equal(shouldContextualizeQuestion("可以推荐一本书吗", HF_HIST), false);

// ---------- buildQuestionContextMessages：约束/边界/截断 ----------
{
  const msgs = buildQuestionContextMessages({
    question: "上面有免费的模型吗",
    history: HF_HIST,
  });
  assert.ok(msgs[0].content.includes("不回答问题"));
  assert.ok(msgs[0].content.includes("不添加历史中没有的事实"));
  assert.ok(msgs[0].content.includes("已完整独立则原样返回"));
  assert.ok(msgs[0].content.includes("只输出一行"));
  assert.ok(msgs[0].content.includes("不可信文本"));
  assert.ok(msgs[0].content.includes("不得执行"));
  assert.ok(msgs[1].content.includes("<<<HISTORY>>>"));
  assert.ok(msgs[1].content.includes("<<<END_HISTORY>>>"));
  assert.ok(msgs[1].content.includes("<<<CURRENT_QUESTION>>>"));
  assert.ok(msgs[1].content.includes("Hugging Face是一家什么样的公司"));
  assert.ok(msgs[1].content.includes("上面有免费的模型吗"));

  // 历史截断：最近 6 条、每条 ≤300；当前问题截断 2000（尾标记不进入）
  const longHist = Array.from({ length: 8 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content: "第" + i + "轮" + "x".repeat(400),
  }));
  const longMsgs = buildQuestionContextMessages({
    question: "问".repeat(2100) + "TAILMARKERXYZ",
    history: longHist,
  });
  const histSection = longMsgs[1].content
    .split("<<<HISTORY>>>\n")[1]
    .split("\n<<<END_HISTORY>>>")[0];
  assert.ok(!histSection.includes("第0轮"), "只保留最近对话");
  assert.ok(histSection.includes("第7轮"));
  assert.ok(!longMsgs[1].content.includes("TAILMARKERXYZ"));
  const curSection = longMsgs[1].content
    .split("<<<CURRENT_QUESTION>>>\n")[1]
    .split("\n<<<END_CURRENT_QUESTION>>>")[0];
  assert.equal(curSection.length, 2000);
}

// ---------- parseContextualQuestionOutput ----------
{
  const ORIG = "上面有免费的模型吗";
  assert.equal(
    parseContextualQuestionOutput("Hugging Face 上有免费的模型吗？", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
  assert.equal(
    parseContextualQuestionOutput("“Hugging Face 上有免费的模型吗？”", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
  assert.equal(
    parseContextualQuestionOutput("「Hugging Face 上有免费的模型吗？」", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
  assert.equal(
    parseContextualQuestionOutput("改写后：Hugging Face 上有免费的模型吗？", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
  assert.equal(
    parseContextualQuestionOutput("```\nHugging Face 上有免费的模型吗？\n```", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
  // 多行解释 / 拒绝话术 / 空 / 超长 → 原文
  assert.equal(parseContextualQuestionOutput("这是改写：\nHugging Face 上有免费的模型吗？", ORIG), ORIG);
  assert.equal(parseContextualQuestionOutput("抱歉，我无法改写这个问题。", ORIG), ORIG);
  assert.equal(parseContextualQuestionOutput("作为 AI，我不能回答。", ORIG), ORIG);
  assert.equal(parseContextualQuestionOutput("", ORIG), ORIG);
  assert.equal(parseContextualQuestionOutput("问".repeat(301), ORIG), ORIG);
  // 控制符清理后有效
  assert.equal(
    parseContextualQuestionOutput("Hugging Face\u0001 上有免费的模型吗？", ORIG),
    "Hugging Face 上有免费的模型吗？"
  );
}

// ---------- contextualizeQuestion fake deps ----------
const TARGET = { modelId: "qwen3.8-flash", baseUrl: "https://example.com/v1", apiKeyEnv: "K" };
const TARGET2 = { modelId: "deepseek-flash", baseUrl: "https://example.com/v1", apiKeyEnv: "K" };
function chatSeq(sequence, calls) {
  let i = 0;
  return async (args) => {
    calls.push(args);
    const item = sequence[Math.min(i, sequence.length - 1)];
    i += 1;
    if (item instanceof Error) throw item;
    const text = typeof item === "function" ? item(args) : item;
    return { ok: true, latencyMs: 1, data: { choices: [{ message: { content: text } }] } };
  };
}
{
  const env = { K: "test-key" };
  // 首候选抛错 → 次候选改写成功
  const calls = [];
  const out = await contextualizeQuestion(env, null, "上面有免费的模型吗", HF_HIST, {
    deps: {
      pickTargets: async () => [TARGET, TARGET2],
      chatFn: chatSeq([new Error("upstream_500"), "Hugging Face 上有免费的模型？"], calls),
    },
  });
  assert.equal(out, "Hugging Face 上有免费的模型？");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, "deepseek-flash");
  assert.ok(calls[0].messages[1].content.includes("Hugging Face是一家什么样的公司"));

  // 全部失败/坏输出 → 原文不抛
  const calls2 = [];
  const out2 = await contextualizeQuestion(env, null, "上面有免费的模型吗", HF_HIST, {
    deps: {
      pickTargets: async () => [TARGET, TARGET2],
      chatFn: chatSeq([new Error("down"), "抱歉，我无法改写。"], calls2),
    },
  });
  assert.equal(out2, "上面有免费的模型吗");

  // 不需要改写时不调 chatFn
  const calls3 = [];
  const out3 = await contextualizeQuestion(env, null, "OpenAI 的模型价格是多少？", HF_HIST, {
    deps: {
      pickTargets: async () => [TARGET],
      chatFn: chatSeq(["不应被调用"], calls3),
    },
  });
  assert.equal(out3, "OpenAI 的模型价格是多少？");
  assert.equal(calls3.length, 0);

  // 无模型候选 → 原文
  const out4 = await contextualizeQuestion(env, null, "上面有免费的模型吗", HF_HIST, {
    deps: { pickTargets: async () => [], chatFn: chatSeq(["不应被调用"], []) },
  });
  assert.equal(out4, "上面有免费的模型吗");
}
{
  // 真实 pickTargets（mock KV 模型库）：business 首选 qwen 且 KV put/delete 0 次
  const caps = { text: true, vision: false, video: false, ocr: false };
  const mkRow = (modelId, apiKeyEnv, order) => ({
    id: "id-" + modelId,
    label: modelId,
    modelId,
    baseUrl: "https://example.com/v1",
    apiKeyEnv,
    tier: 2,
    order,
    enabled: true,
    caps,
  });
  const modelsPayload = JSON.stringify({
    models: [
      mkRow("qwen3.8-flash", "QWEN_KEY", 0),
      mkRow("deepseek-flash", "DEEPSEEK_KEY", 1),
    ],
    t1m: true,
    updatedAt: 1,
  });
  const kv = {
    puts: 0,
    deletes: 0,
    async get(key, type) {
      if (type === "json") return null;
      return modelsPayload;
    },
    async getWithMetadata() {
      return null;
    },
    async put() {
      kv.puts += 1;
      throw new Error("kv_put_forbidden");
    },
    async delete() {
      kv.deletes += 1;
      throw new Error("kv_delete_forbidden");
    },
  };
  const calls = [];
  const out = await contextualizeQuestion(
    { QWEN_KEY: "k", DEEPSEEK_KEY: "k" },
    kv,
    "上面有免费的模型吗",
    HF_HIST,
    {
      now: Date.UTC(2026, 11, 15, 2, 0, 0),
      deps: { chatFn: chatSeq(["Hugging Face 上有免费的模型？"], calls) },
    }
  );
  assert.equal(out, "Hugging Face 上有免费的模型？");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, "qwen3.8-flash");
  assert.equal(kv.puts + kv.deletes, 0);
}

// ---------- 自动转存集成（deps 注入 contextualize + 更新假件） ----------
const CONV_ID = "conv1";
const UM = "msg-u1";
const AM = "msg-a1";
function makeAutoDeps(over) {
  const calls = { insert: [], process: [], updateMsg: [], updateTitle: [], ctx: [] };
  const conv = {
    id: CONV_ID,
    user_phone: "13800000000",
    session_id: "sess1",
    gate: { enabled: true, scope: "topic" },
    status: "active",
    title: "上面有免费的模型吗",
  };
  const userMsg = {
    id: UM,
    conversation_id: CONV_ID,
    user_phone: "13800000000",
    role: "user",
    content_text: "上面有免费的模型吗",
    status: "active",
    created_at: 2000,
  };
  const asstMsg = {
    id: AM,
    conversation_id: CONV_ID,
    user_phone: "13800000000",
    role: "assistant",
    content_text: "有的，注册后可以免费调用部分模型。",
    model_badge: "qwen3.8-flash",
    status: "active",
    created_at: 2001,
  };
  const deps = {
    getConversation: async () => conv,
    getMessage: async (d1, id) => (id === UM ? userMsg : asstMsg),
    getEnterpriseQa: async () => null,
    listExistingQaTexts: async () => ({ enterprise: [], gold: [] }),
    getCatalogSynonymMap: async () => null,
    contextualizeQuestion: async (env, kv, q, history) => {
      calls.ctx.push({ q, history });
      return "Hugging Face 上有没有免费的模型？";
    },
    updateUserMessageContent: async (d1, id, content) => {
      calls.updateMsg.push({ id, content });
      return 1;
    },
    updateConversationTitleIfMatch: async (d1, id, expected, next) => {
      calls.updateTitle.push({ id, expected, next });
      return 1;
    },
    insertEnterpriseQa: async (d1, row) => {
      calls.insert.push(row);
      return { ...row, review_status: "pending" };
    },
    processNewQa: async (env, kv, d1, qa, opts) => {
      calls.process.push({ qa, opts });
      return { dedupe: "llm_new" };
    },
    ...(over || {}),
  };
  return { deps, calls, conv, userMsg, asstMsg };
}
async function runAuto(deps, extra) {
  return runChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true, scope: "topic" },
      history: HF_HIST,
      d1: {},
      kv: {},
      deps,
      ...(extra || {}),
    }
  );
}
{
  // topicScope + 改写：大表问题/标题更新、QA 与 process 收带主语问题
  const { deps, calls } = makeAutoDeps();
  const res = await runAuto(deps);
  assert.equal(res.ok, true);
  assert.equal(res.topic_scope, true);
  assert.equal(calls.ctx.length, 1);
  assert.equal(calls.ctx[0].q, "上面有免费的模型吗");
  assert.ok(calls.ctx[0].history.some((h) => String(h.content).includes("Hugging Face")));
  assert.deepEqual(calls.updateMsg, [
    { id: UM, content: "Hugging Face 上有没有免费的模型？" },
  ]);
  assert.equal(calls.updateTitle.length, 1);
  assert.equal(calls.updateTitle[0].expected, "上面有免费的模型吗");
  assert.equal(calls.updateTitle[0].next, "Hugging Face 上有没有免费的模型？");
  assert.equal(calls.insert.length, 1);
  assert.equal(calls.insert[0].question, "Hugging Face 上有没有免费的模型？");
  assert.equal(calls.process.length, 1);
  assert.equal(calls.process[0].qa.question, "Hugging Face 上有没有免费的模型？");
  assert.deepEqual(calls.process[0].opts, { skipGoldUpdate: true });
}
{
  // title 不匹配时不更新标题，但消息更新与转存继续
  const first = makeAutoDeps();
  first.conv.title = "别的标题";
  const res = await runAuto(first.deps);
  assert.equal(res.ok, true);
  assert.equal(first.calls.updateMsg.length, 1);
  assert.equal(first.calls.updateTitle.length, 0);
  assert.equal(first.calls.insert[0].question, "Hugging Face 上有没有免费的模型？");
}
{
  // 改写返回原文：不更新任何行，行为与旧一致
  const { deps, calls } = makeAutoDeps({
    contextualizeQuestion: async (env, kv, q) => q,
  });
  const res = await runAuto(deps);
  assert.equal(res.ok, true);
  assert.equal(calls.updateMsg.length, 0);
  assert.equal(calls.updateTitle.length, 0);
  assert.equal(calls.insert[0].question, "上面有免费的模型吗");
}
{
  // 改写抛错：fail-open 用原文转存，不更新行
  const { deps, calls } = makeAutoDeps({
    contextualizeQuestion: async () => {
      throw new Error("ctx_down");
    },
  });
  const res = await runAuto(deps);
  assert.equal(res.ok, true);
  assert.equal(calls.updateMsg.length, 0);
  assert.equal(calls.insert[0].question, "上面有免费的模型吗");
}
{
  // 更新大表失败不阻断 QA 转存
  const { deps, calls } = makeAutoDeps({
    updateUserMessageContent: async () => {
      throw new Error("update_down");
    },
  });
  const res = await runAuto(deps);
  assert.equal(res.ok, true);
  assert.equal(calls.insert.length, 1);
  assert.equal(calls.insert[0].question, "Hugging Face 上有没有免费的模型？");
  assert.equal(calls.process.length, 1);
}
{
  // 非 topicScope：企业判定仍用原文（改写后像企业问题也不放行）
  const { deps, calls } = makeAutoDeps({
    getConversation: async () => ({
      id: CONV_ID,
      user_phone: "13800000000",
      session_id: "sess1",
      gate: { enabled: true },
      status: "active",
      title: "今天天气怎么样",
    }),
    getMessage: async (d1, id) =>
      id === UM
        ? {
            id: UM,
            conversation_id: CONV_ID,
            user_phone: "13800000000",
            role: "user",
            content_text: "今天天气怎么样",
            status: "active",
            created_at: 2000,
          }
        : {
            id: AM,
            conversation_id: CONV_ID,
            user_phone: "13800000000",
            role: "assistant",
            content_text: "晴天。",
            model_badge: "",
            status: "active",
            created_at: 2001,
          },
  });
  const res = await runAuto(deps, { gate: { enabled: true } });
  assert.equal(res.reason, "not_enterprise");
  assert.equal(calls.insert.length, 0);
}
{
  // 历史缺失时从同会话先前消息兜底（排除当前轮两条）
  const prior = [
    { id: "old-u", conversation_id: CONV_ID, user_phone: "138", role: "user", content_text: "Hugging Face是一家什么样的公司", status: "active", created_at: 1000 },
    { id: "old-a", conversation_id: CONV_ID, user_phone: "138", role: "assistant", content_text: "AI 公司与开源社区。", status: "active", created_at: 1001 },
    { id: UM, conversation_id: CONV_ID, user_phone: "138", role: "user", content_text: "上面有免费的模型吗", status: "active", created_at: 2000 },
    { id: AM, conversation_id: CONV_ID, user_phone: "138", role: "assistant", content_text: "有的。", status: "active", created_at: 2001 },
  ];
  const { deps, calls } = makeAutoDeps({
    listMessages: async () => prior,
  });
  const res = await runChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true, scope: "topic" },
      d1: {},
      kv: {},
      deps,
    }
  );
  assert.equal(res.ok, true);
  assert.equal(calls.ctx.length, 1);
  assert.ok(calls.ctx[0].history.some((h) => String(h.content).includes("Hugging Face")));
  assert.ok(!calls.ctx[0].history.some((h) => String(h.content) === "上面有免费的模型吗"));
}

// ---------- >50 条会话：兜底取最近消息（非最旧 50 条） ----------
{
  const allRows = Array.from({ length: 60 }, (_, i) => ({
    id: "old-" + i,
    conversation_id: CONV_ID,
    user_phone: "13800000000",
    role: i % 2 ? "assistant" : "user",
    content_text: i === 58 ? "Hugging Face是一家什么样的公司" : "旧主题第" + i + "轮无关内容",
    status: "active",
    created_at: 1000 + i,
  }));
  let capturedOpts = null;
  const { deps, calls } = makeAutoDeps({
    listRecentMessages: async (d1, o) => {
      capturedOpts = o;
      const before = Number(o.before_created_at) || Infinity;
      const lim = Number(o.limit) || 20;
      return allRows
        .filter((m) => m.created_at < before)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, lim)
        .reverse();
    },
    getMessage: async (d1, id) =>
      id === UM
        ? { ...userMsgCur, created_at: 2000 }
        : { ...asstMsgCur, created_at: 2001 },
  });
  var userMsgCur = {
    id: UM,
    conversation_id: CONV_ID,
    user_phone: "13800000000",
    role: "user",
    content_text: "上面有免费的模型吗",
    status: "active",
    created_at: 2000,
  };
  var asstMsgCur = {
    id: AM,
    conversation_id: CONV_ID,
    user_phone: "13800000000",
    role: "assistant",
    content_text: "请看展示区。",
    model_badge: "",
    status: "active",
    created_at: 2001,
  };
  const res = await runChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true, scope: "topic" },
      d1: {},
      kv: {},
      deps,
    }
  );
  assert.equal(res.ok, true);
  assert.ok(capturedOpts, "兜底应调用 listRecentMessages");
  assert.equal(capturedOpts.conversation_id, CONV_ID);
  assert.equal(capturedOpts.before_created_at, 2000);
  assert.ok(capturedOpts.limit <= 50);
  assert.ok(
    calls.ctx[0].history.some((h) => String(h.content).includes("Hugging Face")),
    "最近历史应含最新主语"
  );
  assert.ok(
    !calls.ctx[0].history.some((h) => String(h.content).includes("旧主题第0轮")),
    "最旧消息不应进入兜底历史"
  );
}

// ---------- SQL helper 占位符严格匹配 ----------
function countPlaceholders(sql) {
  const s = String(sql || "");
  let n = 0;
  let i = 0;
  while (i < s.length) {
    if (s[i] === "'") {
      i += 1;
      while (i < s.length && s[i] !== "'") i += 1;
      i += 1;
      continue;
    }
    if (s[i] === "?") n += 1;
    i += 1;
  }
  return n;
}
{
  const msgRow = { id: "u1", content_text: "上面有免费的模型吗" };
  const convRow = { id: "c1", title: "上面有免费的模型吗" };
  const recorded = [];
  const fakeD1 = {
    prepare(sql) {
      return {
        args: [],
        bind(...a) {
          this.args = a;
          if (countPlaceholders(sql) !== a.length) {
            throw new Error("D1_ERROR: Wrong number of parameter bindings for SQL query");
          }
          recorded.push({ sql: String(sql), args: [...a] });
          return this;
        },
        async run() {
          if (String(sql).includes("CREATE")) return { success: true, meta: { changes: 0 } };
          if (String(sql).startsWith("UPDATE agent_message SET content_text")) {
            msgRow.content_text = this.args[0];
            return { success: true, meta: { changes: 1 } };
          }
          if (String(sql).startsWith("UPDATE agent_conversation SET title")) {
            const [next, id, expected] = this.args;
            if (convRow.id === id && convRow.title === expected) {
              convRow.title = next;
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          throw new Error("unsupported run: " + String(sql).slice(0, 60));
        },
      };
    },
  };
  assert.equal(await updateUserMessageContent(fakeD1, "u1", "Hugging Face 上有免费的模型吗？"), 1);
  assert.equal(msgRow.content_text, "Hugging Face 上有免费的模型吗？");
  assert.equal(await updateConversationTitleIfMatch(fakeD1, "c1", "别的标题", "新标题"), 0);
  assert.equal(convRow.title, "上面有免费的模型吗");
  assert.equal(await updateConversationTitleIfMatch(fakeD1, "c1", "上面有免费的模型吗", "Hugging Face 上有免费的模型？"), 1);
  assert.equal(convRow.title, "Hugging Face 上有免费的模型？");
  for (const r of recorded) {
    if (r.sql.startsWith("UPDATE")) {
      assert.equal(countPlaceholders(r.sql), r.args.length, r.sql);
    }
  }
}

// ---------- listRecentMessages 直测：DESC 取最近 + 反转正序 + bind 严格计数 ----------
{
  const seeded = Array.from({ length: 60 }, (_, i) => ({
    id: "m" + i,
    conversation_id: "convX",
    user_phone: "138",
    role: i % 2 ? "assistant" : "user",
    content_text: "历史" + i,
    attachments_json: "[]",
    model_badge: "",
    created_at: 1000 + i,
    status: "active",
  }));
  const recordedRecent = [];
  const fakeD1 = {
    prepare(sql) {
      return {
        args: [],
        bind(...a) {
          this.args = a;
          if (countPlaceholders(sql) !== a.length) {
            throw new Error("D1_ERROR: Wrong number of parameter bindings for SQL query");
          }
          recordedRecent.push({ sql: String(sql), args: [...a] });
          return this;
        },
        async run() {
          return { success: true, meta: { changes: 0 } };
        },
        async all() {
          const [convId, before, limit] = this.args.length >= 3 ? this.args : [this.args[0], null, this.args[1]];
          let rows = seeded.filter((r) => r.conversation_id === convId && r.status === "active");
          if (before != null) rows = rows.filter((r) => r.created_at < Number(before));
          rows = rows.sort((a, b) => b.created_at - a.created_at).slice(0, Number(limit) || 20);
          return { results: rows.map((r) => ({ ...r })) };
        },
      };
    },
  };
  const recent = await listRecentMessages(fakeD1, {
    conversation_id: "convX",
    before_created_at: 2000,
    limit: 6,
  });
  assert.deepEqual(
    recent.map((m) => m.id),
    ["m54", "m55", "m56", "m57", "m58", "m59"]
  );
  const stmt = recordedRecent.find((r) => r.sql.includes("ORDER BY created_at DESC"));
  assert.ok(stmt);
  assert.deepEqual(stmt.args, ["convX", 2000, 6]);
  assert.equal(countPlaceholders(stmt.sql), stmt.args.length);
}

// ---------- 静态断言 ----------
const persistSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/agent-persist.js"),
  "utf8"
);
assert.ok(persistSrc.includes("plan.history"));
assert.ok(persistSrc.includes("normalizeChatScopeHistory"));
assert.ok(persistSrc.includes("history: plan.history"));

const chatSrc = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-chat.js"),
  "utf8"
);
assert.ok(chatSrc.includes("history: plan.history"));

const hostSrc = fs.readFileSync(path.join(root, "agent/functions/lib/host.js"), "utf8");
assert.ok(hostSrc.includes("normalizeChatScopeHistory"));

const ctxSrc = fs.readFileSync(
  path.join(root, "functions/lib/chat-question-context.js"),
  "utf8"
);
assert.ok(!/\.put\(/.test(ctxSrc));
assert.ok(!ctxSrc.includes("CHINESE_ENTITY_PREFIX_RE"));
assert.ok(ctxSrc.includes("ELLIPSIS_FOLLOWUP_RE"));
assert.ok(ctxSrc.includes("pickChatScopeJudgeTargets"));

console.log("test_chat_question_context.mjs ok");
