import assert from "node:assert/strict";
import {
  ensureConversation,
  getConversation,
  insertChatMessage,
  getMessage,
  listConversations,
  listMessages,
  softDeleteConversation,
  restoreConversation,
  hardDeleteConversation,
  writeAdminAudit,
} from "../../functions/lib/agent-chat-store.js";
import {
  beginChatTurn,
  finishChatTurn,
} from "../../agent/functions/lib/agent-persist.js";
import { scheduleChatAutoQaTransfer } from "../../functions/lib/chat-auto-qa.js";

/** 统计 SQL 占位符数量（跳过单引号字符串字面量与注释） */
function countPlaceholders(sql) {
  const s = String(sql || "");
  let n = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "'") {
      i += 1;
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            i += 2;
            continue;
          }
          break;
        }
        i += 1;
      }
      i += 1;
      continue;
    }
    if (c === "-" && s[i + 1] === "-") {
      while (i < s.length && s[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && s[i + 1] === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (c === "?") n += 1;
    i += 1;
  }
  return n;
}

/** 严格 fake D1：bind 参数数与占位符不一致时抛与生产同款错误 */
class StrictFakeD1 {
  constructor() {
    this.conversations = new Map();
    this.messages = new Map();
    this.audits = new Map();
    this.recorded = [];
  }
  prepare(sql) {
    const self = this;
    const stmt = {
      args: [],
      bind(...a) {
        this.args = a;
        const expected = countPlaceholders(sql);
        if (expected !== a.length) {
          throw new Error(
            "D1_ERROR: Wrong number of parameter bindings for SQL query"
          );
        }
        self.recorded.push({ sql: String(sql), args: [...a] });
        return this;
      },
      async run() {
        if (!this.args.length && countPlaceholders(sql) === 0) {
          self.recorded.push({ sql: String(sql), args: [] });
        }
        return self.execRun(sql, this.args);
      },
      async all() {
        return self.execAll(sql, this.args);
      },
      async first() {
        return self.execFirst(sql, this.args);
      },
    };
    return stmt;
  }
  convRowsSorted() {
    return [...this.conversations.values()].sort((a, b) => b.updated_at - a.updated_at);
  }
  execRun(sql, args) {
    const s = String(sql);
    if (s.includes("CREATE TABLE") || s.includes("CREATE INDEX")) {
      return { success: true, meta: { changes: 0 } };
    }
    if (s.startsWith("INSERT INTO agent_conversation")) {
      const [id, user_phone, session_id, gate_json, title, lastT, createdT, updatedT] = args;
      const existing = this.conversations.get(id);
      if (existing) {
        existing.updated_at = updatedT;
        if (gate_json !== "{}") existing.gate_json = gate_json;
        if (!existing.title) existing.title = title;
        return { success: true, meta: { changes: 1 } };
      }
      this.conversations.set(id, {
        id,
        user_phone,
        session_id,
        gate_json,
        title,
        message_count: 0,
        last_message_at: lastT,
        created_at: createdT,
        updated_at: updatedT,
        status: "active",
        deleted_at: null,
      });
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("INSERT OR IGNORE INTO agent_message")) {
      const [id, conversation_id, user_phone, role, content_text, attachments_json, model_badge, t] =
        args;
      if (this.messages.has(id)) return { success: true, meta: { changes: 0 } };
      this.messages.set(id, {
        id,
        conversation_id,
        user_phone,
        role,
        content_text,
        attachments_json,
        model_badge,
        created_at: t,
        status: "active",
      });
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("UPDATE agent_conversation") && s.includes("message_count = message_count + 1")) {
      const [t, t2, convId] = args;
      const row = this.conversations.get(convId);
      if (!row) return { success: true, meta: { changes: 0 } };
      row.message_count += 1;
      row.last_message_at = t;
      row.updated_at = t2;
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("UPDATE agent_message") && s.includes("CASE WHEN")) {
      const [attsJson, attsJson2, content, content2, badge, id] = args;
      const row = this.messages.get(id);
      if (!row) return { success: true, meta: { changes: 0 } };
      if (attsJson !== "[]") row.attachments_json = attsJson2;
      if (content !== "") row.content_text = content2;
      if (badge != null) row.model_badge = badge;
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("UPDATE agent_message SET status = 'deleted'")) {
      let changes = 0;
      for (const m of this.messages.values()) {
        if (m.conversation_id === args[0] && m.status === "active") {
          m.status = "deleted";
          changes += 1;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (s.startsWith("UPDATE agent_message SET status = 'active'")) {
      let changes = 0;
      for (const m of this.messages.values()) {
        if (m.conversation_id === args[0] && m.status === "deleted") {
          m.status = "active";
          changes += 1;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (s.startsWith("UPDATE agent_conversation SET status = 'deleted'")) {
      const [deletedAt, updatedAt, id] = args;
      const row = this.conversations.get(id);
      if (!row || row.status !== "active") return { success: true, meta: { changes: 0 } };
      row.status = "deleted";
      row.deleted_at = deletedAt;
      row.updated_at = updatedAt;
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("UPDATE agent_conversation SET status = 'active'")) {
      const [updatedAt, id] = args;
      const row = this.conversations.get(id);
      if (!row) return { success: true, meta: { changes: 0 } };
      row.status = "active";
      row.deleted_at = null;
      row.updated_at = updatedAt;
      return { success: true, meta: { changes: 1 } };
    }
    if (s.startsWith("DELETE FROM agent_message")) {
      let changes = 0;
      for (const [id, m] of [...this.messages.entries()]) {
        if (m.conversation_id === args[0]) {
          this.messages.delete(id);
          changes += 1;
        }
      }
      return { success: true, meta: { changes } };
    }
    if (s.startsWith("DELETE FROM agent_conversation")) {
      const ok = this.conversations.delete(args[0]);
      return { success: true, meta: { changes: ok ? 1 : 0 } };
    }
    if (s.startsWith("INSERT OR REPLACE INTO agent_admin_audit")) {
      this.audits.set(args[0], [...args]);
      return { success: true, meta: { changes: 1 } };
    }
    throw new Error("StrictFakeD1 unsupported run: " + s.slice(0, 80));
  }
  execAll(sql, args) {
    const s = String(sql);
    if (s.startsWith("SELECT") && s.includes("FROM agent_conversation")) {
      let rows = this.convRowsSorted();
      if (s.includes("user_phone = ?")) {
        rows = rows.filter((r) => r.user_phone === args[0]);
      }
      if (s.includes("status = 'active'")) rows = rows.filter((r) => r.status === "active");
      const limit = Number(args[args.length - 2]) || 100;
      const offset = Number(args[args.length - 1]) || 0;
      return { results: rows.slice(offset, offset + limit).map((r) => ({ ...r })) };
    }
    if (s.startsWith("SELECT") && s.includes("FROM agent_message")) {
      let rows = [...this.messages.values()].sort((a, b) => a.created_at - b.created_at);
      let idx = 0;
      if (s.includes("conversation_id = ?")) {
        const cid = args[idx++];
        rows = rows.filter((r) => r.conversation_id === cid);
      }
      if (s.includes("user_phone = ?")) {
        const phone = args[idx++];
        rows = rows.filter((r) => r.user_phone === phone);
      }
      if (s.includes("status = 'active'")) rows = rows.filter((r) => r.status === "active");
      const limit = Number(args[args.length - 1]) || 200;
      return { results: rows.slice(0, limit).map((r) => ({ ...r })) };
    }
    throw new Error("StrictFakeD1 unsupported all: " + s.slice(0, 80));
  }
  execFirst(sql, args) {
    const s = String(sql);
    if (s.includes("FROM agent_conversation")) {
      const row = this.conversations.get(args[0]);
      if (!row) return null;
      if (s.includes("status = 'active'") && row.status !== "active") return null;
      return { ...row };
    }
    if (s.includes("FROM agent_message")) {
      const row = this.messages.get(args[0]);
      return row ? { ...row } : null;
    }
    throw new Error("StrictFakeD1 unsupported first: " + s.slice(0, 80));
  }
}

// ---------- fake 自身能捕获旧 bug 形态（9 bind / 8 占位符） ----------
{
  const fake = new StrictFakeD1();
  assert.equal(
    countPlaceholders(
      "INSERT INTO agent_conversation (id, user_phone, session_id, gate_json, title, message_count, last_message_at, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'active')"
    ),
    8
  );
  assert.throws(
    () =>
      fake
        .prepare(
          "INSERT INTO agent_conversation (id, user_phone, session_id, gate_json, title, message_count, last_message_at, created_at, updated_at, status) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'active')"
        )
        .bind("c1", "138", "s", "{}", "t", 1, 1, 1, 1),
    /Wrong number of parameter bindings/
  );
}

// ---------- ensureConversation + insertChatMessage 全链路 ----------
{
  const d1 = new StrictFakeD1();
  const conv = await ensureConversation(d1, {
    id: "conv1",
    user_phone: "13800000000",
    session_id: "sess1",
    gate: { enabled: true, scope: "topic" },
    title: "你好",
  });
  assert.equal(conv.id, "conv1");
  assert.equal(conv.status, "active");
  assert.equal(conv.gate.scope, "topic");
  const insertStmt = d1.recorded.find((r) => r.sql.startsWith("INSERT INTO agent_conversation"));
  assert.ok(insertStmt);
  assert.equal(countPlaceholders(insertStmt.sql), 8);
  assert.equal(insertStmt.args.length, 8);

  const um = await insertChatMessage(d1, {
    id: "u1",
    conversation_id: "conv1",
    user_phone: "13800000000",
    role: "user",
    content_text: "你们有什么产品？",
    attachments: [],
  });
  assert.equal(um.id, "u1");
  const am = await insertChatMessage(d1, {
    id: "a1",
    conversation_id: "conv1",
    user_phone: "13800000000",
    role: "assistant",
    content_text: "产品在展示区。",
    attachments: [],
    model_badge: "deepseek-flash",
  });
  assert.equal(am.role, "assistant");
  assert.equal((await getConversation(d1, "conv1")).message_count, 2);

  // 幂等重插（CASE 更新分支，6 占位符/6 bind）：空内容不覆盖原内容
  const again = await insertChatMessage(d1, {
    id: "u1",
    conversation_id: "conv1",
    user_phone: "13800000000",
    role: "user",
    content_text: "",
    attachments: [],
  });
  assert.equal(again.content_text, "你们有什么产品？");
  assert.equal((await getConversation(d1, "conv1")).message_count, 2);

  assert.equal((await listConversations(d1, { user_phone: "13800000000" })).length, 1);
  assert.equal((await listMessages(d1, { conversation_id: "conv1" })).length, 2);
  assert.equal((await getMessage(d1, "a1")).model_badge, "deepseek-flash");

  // audit
  const auditId = await writeAdminAudit(d1, {
    admin_phone: "13900000000",
    action: "test_action",
    target_type: "qa",
    target_id: "x1",
    note: "hi",
  });
  assert.ok(auditId);
  assert.ok(d1.audits.has(auditId));

  // softDelete → restore → hardDelete
  assert.ok((await softDeleteConversation(d1, "conv1")) >= 1);
  assert.equal(await getConversation(d1, "conv1"), null);
  assert.equal((await getMessage(d1, "u1")).status, "deleted");
  assert.ok((await restoreConversation(d1, "conv1")) >= 1);
  assert.equal((await getConversation(d1, "conv1")).status, "active");
  assert.equal((await getMessage(d1, "u1")).status, "active");
  assert.ok((await hardDeleteConversation(d1, "conv1")) >= 1);
  assert.equal(await getConversation(d1, "conv1"), null);
  assert.equal((await listMessages(d1, { conversation_id: "conv1" })).length, 0);
}

// ---------- beginChatTurn/finishChatTurn + gate topic 自动转存调度 ----------
{
  const d1 = new StrictFakeD1();
  const env = { D1: d1 };
  const plan = {
    enabled: true,
    phone: "13900000000",
    session_id: "sess9",
    message_id: "u9",
    conversation_id: "",
    gate: { enabled: true, scope: "topic", scope_topic_id: "t1" },
    attachments: [],
  };
  const head = await beginChatTurn(env, plan, { user_text: "qwen3.8-flash 与 omni 区别哪个好" });
  assert.ok(head.conversation_id);
  assert.equal(head.message_id, "u9");
  const tail = await finishChatTurn(env, plan, {
    conversation_id: head.conversation_id,
    reply: "两者的区别如下……",
    model_badge: "qwen3.8-flash",
  });
  assert.ok(tail.assistant_message_id);
  assert.notEqual(tail.assistant_message_id, head.message_id);

  const conv = await getConversation(d1, head.conversation_id);
  assert.equal(conv.gate.scope, "topic");
  assert.equal(conv.message_count, 2);

  // gate.enabled 且 topicScope：调度后真实读行 → insert pending + processNewQa(skipGolUpdate)
  const inserted = [];
  const processed = [];
  let scheduled = null;
  const work = scheduleChatAutoQaTransfer(env, {
    conversation_id: head.conversation_id,
    message_id: head.message_id,
    assistant_message_id: tail.assistant_message_id,
    gate: plan.gate,
    d1,
    kv: {},
    waitUntil: (p) => {
      scheduled = p;
    },
    deps: {
      listExistingQaTexts: async () => ({ enterprise: [], gold: [] }),
      getCatalogSynonymMap: async () => null,
      insertEnterpriseQa: async (dd1, row) => {
        inserted.push(row);
        return { ...row, review_status: "pending" };
      },
      processNewQa: async (e2, kv2, dd1, qa, opts) => {
        processed.push({ qa, opts });
        return { dedupe: "llm_new" };
      },
    },
  });
  assert.equal(scheduled, work);
  const res = await work;
  assert.equal(res.ok, true);
  assert.equal(res.topic_scope, true);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].answer_mode, "prose");
  assert.equal(processed.length, 1);
  assert.deepEqual(processed[0].opts, { skipGoldUpdate: true });
}

console.log("test_agent_chat_persist_bind.mjs ok");
