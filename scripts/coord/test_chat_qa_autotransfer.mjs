import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDevTeamMember } from "../../functions/lib/wx-notify.js";
import {
  normalizeQaCompareText,
  buildAutoQaId,
  isEnterpriseAutoQaQuestion,
  runChatAutoQaTransfer,
  scheduleChatAutoQaTransfer,
  defaultListExistingQaTexts,
  DEDUPE_SCAN_PAGE_SIZE,
} from "../../functions/lib/chat-auto-qa.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ---------- isDevTeamMember 矩阵 ----------
function memberRow({ mask, tier, status = 1, cntDev, tierField = "uA_Tier" }) {
  const metadata = { type: Number(mask).toString(2), status: String(status) };
  if (tier !== undefined && tier !== null) metadata[tierField] = tier;
  if (cntDev !== undefined) metadata.cnt_dev = cntDev;
  return { value: { wxu: "openid-x" }, metadata };
}
const MASK_DEV = 0x10;
const MASK_A = 0x40;
assert.equal(isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 4 })), true);
assert.equal(isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 5 })), true);
assert.equal(isDevTeamMember(memberRow({ mask: MASK_A, tier: 5 })), false, "缺 CNT_DEV");
assert.equal(isDevTeamMember(memberRow({ mask: MASK_DEV, tier: 5 })), false, "缺 A 类位");
assert.equal(isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 3 })), false);
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 5, status: 3 })),
  false,
  "已注销"
);
assert.equal(isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A })), false, "无 tier");
// legacy cnt_dev 分字段：第 5 位为 1 时按分字段判定，仍须 A 类位 + tier>=4
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_A, tier: 4, cntDev: "10000" })),
  true
);
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_A, tier: 3, cntDev: "10000" })),
  false
);
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_DEV, tier: 5, cntDev: "10000" })),
  false
);
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 5, cntDev: "00000" })),
  false,
  "cnt_dev 分字段关时优先于聚合掩码"
);
// ua_tier 小写回退
assert.equal(
  isDevTeamMember(memberRow({ mask: MASK_DEV | MASK_A, tier: 4, tierField: "ua_tier" })),
  true
);
assert.equal(isDevTeamMember(null), false);

// ---------- 纯 helpers ----------
assert.equal(buildAutoQaId("msg-a1"), "chat_msg-a1");
assert.equal(buildAutoQaId("msg-a1"), buildAutoQaId("msg-a1"));
assert.equal(normalizeQaCompareText("你们有什么产品？"), normalizeQaCompareText("你们有什么产品"));
assert.equal(
  normalizeQaCompareText("迪微有哪些产品？"),
  normalizeQaCompareText("你们有哪些产品")
);
assert.equal(isEnterpriseAutoQaQuestion("你们有什么产品？", null), true);
assert.equal(isEnterpriseAutoQaQuestion("今天天气怎么样？", null), false);
assert.equal(isEnterpriseAutoQaQuestion("你好", null), false);

// ---------- auto-transfer 注入 deps ----------
const CONV_ID = "conv1";
const UM = "msg-u1";
const AM = "msg-a1";
const convGate = (over) =>
  Object.assign(
    {
      id: CONV_ID,
      user_phone: "13800000000",
      session_id: "sess1",
      gate: { enabled: true },
      status: "active",
    },
    over || {}
  );
const userMsg = (over) =>
  Object.assign(
    {
      id: UM,
      conversation_id: CONV_ID,
      user_phone: "13800000000",
      role: "user",
      content_text: "你们有什么产品？",
      status: "active",
    },
    over || {}
  );
const asstMsg = (over) =>
  Object.assign(
    {
      id: AM,
      conversation_id: CONV_ID,
      user_phone: "13800000000",
      role: "assistant",
      content_text: "我们有装配线等产品，详情可以看产品展示区。",
      model_badge: "deepseek-flash",
      status: "active",
    },
    over || {}
  );

function makeDeps(over) {
  const calls = { insert: [], process: [], processOpts: [] };
  const deps = {
    getConversation: async () => convGate(),
    getMessage: async (d1, id) => (id === UM ? userMsg() : id === AM ? asstMsg() : null),
    getEnterpriseQa: async () => null,
    listExistingQaTexts: async () => ({ enterprise: [], gold: [] }),
    getCatalogSynonymMap: async () => null,
    insertEnterpriseQa: async (d1, row) => {
      calls.insert.push(row);
      return { ...row, review_status: "pending" };
    },
    processNewQa: async (env, kv, d1, qa, opts) => {
      calls.process.push(qa);
      calls.processOpts.push(opts);
      return { dedupe: "llm_new", notify: { sent: 1 } };
    },
    ...(over || {}),
  };
  return { deps, calls };
}

async function runOnce(deps, extra) {
  return runChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true },
      d1: {},
      kv: {},
      deps,
      ...(extra || {}),
    }
  );
}

// 全新企业问题：insert pending/prose 一次 + processNewQa 一次
{
  const { deps, calls } = makeDeps();
  const res = await runOnce(deps);
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.qa_id, "chat_msg-a1");
  assert.equal(calls.insert.length, 1);
  const row = calls.insert[0];
  assert.equal(row.id, "chat_msg-a1");
  assert.equal(row.question, "你们有什么产品？");
  assert.equal(row.answer_mode, "prose");
  assert.equal(row.intent_catalog, true);
  assert.equal(row.intent_tier, null);
  assert.deepEqual(row.question_attachments, []);
  assert.deepEqual(row.reply_attachments, []);
  assert.equal(row.session_id, "sess1");
  assert.equal(row.user_phone, "13800000000");
  assert.equal(row.model_badge, "deepseek-flash");
  assert.equal(calls.process.length, 1);
  assert.equal(calls.process[0].id, "chat_msg-a1");
  assert.equal(res.process.dedupe, "llm_new");
  // auto-transfer 必须传 skipGoldUpdate：语义合并命中已发布 QA 时不写 gold 不索引
  assert.deepEqual(calls.processOpts[0], { skipGoldUpdate: true });
}

// gate 关闭（opts 层）：直接跳过，不 insert 不 process
{
  const { deps, calls } = makeDeps();
  const res = await runOnce(deps, { gate: { enabled: false } });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "gate_disabled");
  assert.equal(calls.insert.length + calls.process.length, 0);
}

// 会话 gate 非 enabled / 已删除：跳过
{
  const { deps, calls } = makeDeps({
    getConversation: async () => convGate({ gate: { enabled: false } }),
  });
  const res = await runOnce(deps);
  assert.equal(res.reason, "gate_disabled");
  assert.equal(calls.insert.length, 0);

  const del = makeDeps({
    getConversation: async () => convGate({ status: "deleted" }),
  });
  const res2 = await runOnce(del.deps);
  assert.equal(res2.reason, "conversation_inactive");
  assert.equal(del.calls.insert.length, 0);
}

// 非企业问题 / 消息异常：跳过
{
  const weather = makeDeps({
    getMessage: async (d1, id) =>
      id === UM ? userMsg({ content_text: "今天天气怎么样？" }) : asstMsg(),
  });
  assert.equal((await runOnce(weather.deps)).reason, "not_enterprise");
  assert.equal(weather.calls.insert.length, 0);

  const missing = makeDeps({
    getMessage: async (d1, id) => (id === UM ? userMsg() : null),
  });
  assert.equal((await runOnce(missing.deps)).reason, "message_not_found");

  const wrongRole = makeDeps({
    getMessage: async (d1, id) =>
      id === UM ? userMsg({ role: "assistant" }) : asstMsg(),
  });
  assert.equal((await runOnce(wrongRole.deps)).reason, "role_mismatch");

  const emptyReply = makeDeps({
    getMessage: async (d1, id) => (id === UM ? userMsg() : asstMsg({ content_text: "  " })),
  });
  assert.equal((await runOnce(emptyReply.deps)).reason, "empty_content");
}

// 已有 QA（question 与 variants 归一化相同）/ gold 相同：跳过且不 insert 不 process
{
  const dupQa = makeDeps({
    listExistingQaTexts: async () => ({ enterprise: ["你们有什么产品"], gold: [] }),
  });
  const r1 = await runOnce(dupQa.deps);
  assert.equal(r1.reason, "existing_qa");
  assert.equal(dupQa.calls.insert.length + dupQa.calls.process.length, 0);

  const dupVariant = makeDeps({
    listExistingQaTexts: async () => ({
      enterprise: ["完全无关的问题", "你们有什么产品吗"],
      gold: [],
    }),
  });
  assert.equal((await runOnce(dupVariant.deps)).reason, "existing_qa");

  const dupGold = makeDeps({
    listExistingQaTexts: async () => ({ enterprise: [], gold: ["你们有什么产品？"] }),
  });
  const r3 = await runOnce(dupGold.deps);
  assert.equal(r3.reason, "existing_gold");
  assert.equal(dupGold.calls.insert.length + dupGold.calls.process.length, 0);
}

// 幂等：同一 assistant 第二次运行 already_transferred，不重复 insert/process
{
  const store = new Map();
  const { deps, calls } = makeDeps({
    getEnterpriseQa: async (d1, id) => store.get(id) || null,
    insertEnterpriseQa: async (d1, row) => {
      calls.insert.push(row);
      const saved = { ...row, review_status: "pending" };
      store.set(row.id, saved);
      return saved;
    },
  });
  const first = await runOnce(deps);
  assert.equal(first.ok, true);
  const second = await runOnce(deps);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, "already_transferred");
  assert.equal(calls.insert.length, 1);
  assert.equal(calls.process.length, 1);
}

// processNewQa 抛错：已插入行保留，结构化返回 process_error 不抛
{
  const { deps, calls } = makeDeps({
    processNewQa: async () => {
      throw new Error("process_boom");
    },
  });
  const res = await runOnce(deps);
  assert.equal(res.ok, true);
  assert.match(res.process_error, /process_boom/);
  assert.equal(calls.insert.length, 1);
}

// schedule：waitUntil 收到同一 work promise；无 waitUntil 时 fire-and-forget 可 await
{
  const { deps } = makeDeps();
  let scheduled = null;
  const p = scheduleChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true },
      d1: {},
      kv: {},
      deps,
      waitUntil: (w) => {
        scheduled = w;
      },
    }
  );
  assert.equal(scheduled, p);
  assert.equal((await p).ok, true);

  const second = makeDeps();
  const p2 = scheduleChatAutoQaTransfer(
    {},
    {
      conversation_id: CONV_ID,
      message_id: UM,
      assistant_message_id: AM,
      gate: { enabled: true },
      d1: {},
      kv: {},
      deps: second.deps,
    }
  );
  assert.equal((await p2).ok, true);
}

// user 消息带附件：跳过自动转存（留给现有 agent-qa-log 附件链路）
{
  const withAtt = makeDeps({
    getMessage: async (d1, id) =>
      id === UM ? userMsg({ attachments: [{ attachment_id: "att1" }] }) : asstMsg(),
  });
  const res = await runOnce(withAtt.deps);
  assert.equal(res.reason, "has_attachments");
  assert.equal(withAtt.calls.insert.length + withAtt.calls.process.length, 0);
}

// 插入唯一冲突（并发另一来源已以同一确定性 id 插入）：重查 existing 收敛不重复 process
{
  let checks = 0;
  const conflict = makeDeps({
    getEnterpriseQa: async () => {
      checks += 1;
      return checks > 1 ? { id: "chat_msg-a1" } : null;
    },
    insertEnterpriseQa: async () => {
      throw new Error("UNIQUE constraint failed: agent_enterprise_qa.id");
    },
  });
  const res = await runOnce(conflict.deps);
  assert.equal(res.skipped, true);
  assert.equal(res.reason, "already_transferred");
  assert.equal(conflict.calls.process.length, 0);
}

// 有界分页扫描：正常分页读全；超上限 fail-closed 不 insert 不 process
function pagedFakeD1({ qaTotal, goldTotal, alwaysFull }) {
  return {
    prepare(sql) {
      const isGold = sql.includes("agent_qa_gold");
      return {
        args: [],
        bind(...a) {
          this.args = a;
          return this;
        },
        async all() {
          const [cursor, limit] = this.args;
          const lim = Number(limit) || DEDUPE_SCAN_PAGE_SIZE;
          const start = cursor ? Number(String(cursor).replace(/\D/g, "")) || 0 : 0;
          const total = alwaysFull ? Infinity : isGold ? goldTotal || 0 : qaTotal || 0;
          const count = Math.max(0, Math.min(lim, total - start));
          const results = Array.from({ length: count }, (_, i) => {
            const n = start + i + 1;
            const row = {
              id: "id-" + String(n).padStart(6, "0"),
              q_variants: JSON.stringify(["变体" + n]),
            };
            if (isGold) {
              row.question_canonical = "黄金问题" + n;
              row.question_variants = JSON.stringify(["变体" + n]);
            } else {
              row.question = "问题" + n;
            }
            return row;
          });
          return { results };
        },
      };
    },
  };
}
{
  const out = await defaultListExistingQaTexts(
    pagedFakeD1({ qaTotal: 450, goldTotal: 3 })
  );
  assert.equal(out.enterprise.length, 900); // 450 问 + 450 变体，跨 3 页读全
  assert.equal(out.gold.length, 6);

  const overflow = makeDeps();
  const res = await runOnce(overflow.deps, {
    d1: pagedFakeD1({ alwaysFull: true }),
    deps: { ...overflow.deps, listExistingQaTexts: undefined },
  }).catch(() => null);
  // deps.listExistingQaTexts 置 undefined 会回退默认实现（d1 为无限分页 fake）触发溢出
  assert.ok(res && res.reason === "dedupe_scan_overflow", JSON.stringify(res));
  assert.equal(overflow.calls.insert.length, 0);
  assert.equal(overflow.calls.process.length, 0);
}

// topicScope：gate.scope==='topic' 时绕过企业判定，非企业测试问题也可转存
{
  const topicDeps = makeDeps({
    getConversation: async () => convGate({ gate: { enabled: true, scope: "topic" } }),
    getMessage: async (d1, id) =>
      id === UM
        ? userMsg({ content_text: "qwen3.8-flash 与 omni 区别哪个好" })
        : asstMsg(),
  });
  const res = await runOnce(topicDeps.deps);
  assert.equal(res.ok, true);
  assert.equal(res.topic_scope, true);
  assert.equal(topicDeps.calls.insert.length, 1);
  assert.equal(topicDeps.calls.insert[0].answer_mode, "prose");
  assert.equal(topicDeps.calls.process.length, 1);
  assert.deepEqual(topicDeps.calls.processOpts[0], { skipGoldUpdate: true });

  // 同一非企业问题在非 topic scope 仍被跳过
  const plainDeps = makeDeps({
    getMessage: async (d1, id) =>
      id === UM
        ? userMsg({ content_text: "qwen3.8-flash 与 omni 区别哪个好" })
        : asstMsg(),
  });
  const res2 = await runOnce(plainDeps.deps);
  assert.equal(res2.reason, "not_enterprise");
  assert.equal(plainDeps.calls.insert.length, 0);
}

// ---------- 静态断言 ----------
const autoSrc = fs.readFileSync(path.join(root, "functions/lib/chat-auto-qa.js"), "utf8");
assert.ok(!/INSERT INTO agent_qa_gold/.test(autoSrc), "不写 gold");
assert.ok(!autoSrc.includes("publishQaFromReview"));
assert.ok(!autoSrc.includes("indexQaGold"));
assert.ok(autoSrc.includes("insertEnterpriseQa"));
assert.ok(autoSrc.includes("processNewQa"));
assert.ok(autoSrc.includes("agent_enterprise_qa"));
assert.ok(autoSrc.includes("agent_qa_gold"));

const chatSrc = fs.readFileSync(
  path.join(root, "agent/functions/api/llm-chat.js"),
  "utf8"
);
assert.ok(chatSrc.includes("scheduleChatAutoQaTransfer(env, {"));
assert.ok(chatSrc.includes("const bgWaitUntil = reqOpts && reqOpts.waitUntil"));
assert.equal((chatSrc.match(/\}, ctx\.waitUntil\);/g) || []).length, 3);
assert.equal((chatSrc.match(/\}, bgWaitUntil\);/g) || []).length, 4);
assert.ok(chatSrc.includes("async function persistFinish(env, plan, info, payload, waitUntil)"));

const hostSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/host.js"),
  "utf8"
);
assert.ok(hostSrc.includes("scheduleChatAutoQaTransfer"));
assert.ok(hostSrc.includes("functions/lib/chat-auto-qa.js"));

const notifySrc = fs.readFileSync(path.join(root, "functions/lib/wx-notify.js"), "utf8");
assert.ok(notifySrc.includes("MASK_CLASS_A"));
assert.ok(notifySrc.includes("PERSIST_MIN_UA_TIER"));
assert.ok(notifySrc.includes("cntDevBitOn(meta.cnt_dev) === 1"));
assert.ok(notifySrc.includes("if (wxu && isDev)"));

const replySrc = fs.readFileSync(path.join(root, "functions/lib/wx-qa-reply.js"), "utf8");
assert.ok(replySrc.includes("isDevTeamMember(row)"));
assert.ok(replySrc.includes("row.value.wxu !== openid"));

// onRequest 透传 waitUntil（bounded bind）+ 前端共享键来源
assert.ok(/context\.waitUntil\.bind\(context\)/.test(chatSrc));
assert.ok(chatSrc.includes('typeof context.waitUntil === "function"'));

const qaLogSrc = fs.readFileSync(path.join(root, "functions/api/agent-qa-log.js"), "utf8");
assert.ok(qaLogSrc.includes("buildAutoQaId"));
assert.ok(qaLogSrc.includes("source_assistant_message_id"));
assert.ok(qaLogSrc.includes("sharedAutoQaId"));
assert.ok(qaLogSrc.includes("include_deleted: true"));
assert.ok(qaLogSrc.includes("const raced = await getEnterpriseQa"));
// 共享键 existing 检查须在 staging 复制与 insert 之前（先查后写序）
assert.ok(
  qaLogSrc.indexOf("const sharedAutoQaId") <
    qaLogSrc.indexOf("await copyStagingAttachmentsToFinal(") &&
    qaLogSrc.indexOf("const sharedAutoQaId") <
      qaLogSrc.indexOf("await insertEnterpriseQa(d1, {")
);

const assistSrc = fs.readFileSync(path.join(root, "agent/public/ai-assist.js"), "utf8");
assert.ok(assistSrc.includes("source_assistant_message_id:"));
assert.ok(assistSrc.includes("body.source_assistant_message_id"));
assert.ok(assistSrc.includes("j.persist.assistant_message_id"));

const dedupeSrc = fs.readFileSync(path.join(root, "functions/lib/qa-dedupe.js"), "utf8");
assert.ok((dedupeSrc.match(/skipGoldUpdate/g) || []).length >= 2);
assert.ok(dedupeSrc.includes("mergeQaInto(env, d1, dup.dupOf, qa, opts)"));
assert.ok(dedupeSrc.includes("!(opts && opts.skipGoldUpdate)"));

assert.ok(autoSrc.includes("dedupe_scan_overflow"));
assert.ok(autoSrc.includes("ORDER BY id LIMIT ?"));
assert.ok(autoSrc.includes("has_attachments"));
assert.ok(autoSrc.includes("skipGoldUpdate: true"));
assert.ok(autoSrc.includes("topicScope"));
assert.ok(autoSrc.includes('scope === "topic"'));

console.log("test_chat_qa_autotransfer.mjs ok");
