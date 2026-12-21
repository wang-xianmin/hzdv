/**
 * 企业 Agent 会话大表（D1）：agent_conversation / agent_message / agent_admin_audit。
 *
 * 依据草案 R8 §6（DDL 直接沿用 R3 完整定义，仅追加 MF1 的 QA.updated_at 在 agent-qa-d1.js）：
 * - conversation 含 gate_json / title / status；message 含 user_phone / status，且**没有** updated_at
 *   （message 行无 UPDATE 路径：附件状态变更只改 attachments_json 内容，删除走 conversation 软删 + lazy 过滤）。
 * - agent_admin_audit.id 选用 TEXT（uuid）：审计表不参与 AUTOINCREMENT 序列，且需要跨端幂等键。
 */

const CREATE_CONVERSATION_SQL = `
CREATE TABLE IF NOT EXISTS agent_conversation (
  id TEXT PRIMARY KEY,
  user_phone TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  gate_json TEXT NOT NULL DEFAULT '{}',
  title TEXT NOT NULL DEFAULT '',
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  deleted_at INTEGER
)`;

const CREATE_CONVERSATION_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_conv_user_updated
  ON agent_conversation (user_phone, updated_at DESC)`;

const CREATE_MESSAGE_SQL = `
CREATE TABLE IF NOT EXISTS agent_message (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  user_phone TEXT NOT NULL,
  role TEXT NOT NULL,
  content_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  model_badge TEXT,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
)`;

const CREATE_MESSAGE_IDX_CONV = `
CREATE INDEX IF NOT EXISTS idx_agent_msg_conv_created
  ON agent_message (conversation_id, created_at)`;

const CREATE_MESSAGE_IDX_USER = `
CREATE INDEX IF NOT EXISTS idx_agent_msg_user_created
  ON agent_message (user_phone, created_at DESC)`;

const CREATE_AUDIT_SQL = `
CREATE TABLE IF NOT EXISTS agent_admin_audit (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  admin_phone TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  cf_connecting_ip TEXT,
  user_agent TEXT,
  note TEXT NOT NULL DEFAULT ''
)`;

const CREATE_AUDIT_IDX = `
CREATE INDEX IF NOT EXISTS idx_agent_audit_created
  ON agent_admin_audit (created_at DESC)`;

export function nowMs() {
  return Date.now();
}

export function newConversationId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return "cv" + String(nowMs()) + Math.random().toString(16).slice(2, 10);
}

export function newMessageId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return "ms" + String(nowMs()) + Math.random().toString(16).slice(2, 10);
}

export async function ensureAgentChatTables(d1) {
  if (!d1) throw new Error("D1 not configured");
  await d1.prepare(CREATE_CONVERSATION_SQL).run();
  await d1.prepare(CREATE_CONVERSATION_IDX).run();
  await d1.prepare(CREATE_MESSAGE_SQL).run();
  await d1.prepare(CREATE_MESSAGE_IDX_CONV).run();
  await d1.prepare(CREATE_MESSAGE_IDX_USER).run();
  await d1.prepare(CREATE_AUDIT_SQL).run();
  await d1.prepare(CREATE_AUDIT_IDX).run();
}

/** 服务端生成标题（nice-to-have：首条 user 消息截断 50 字；空内容退化为时间戳） */
export function buildConversationTitle(contentText) {
  const text = String(contentText == null ? "" : contentText).trim();
  if (text) return text.slice(0, 50);
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `会话 ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function mapConversationRow(r) {
  if (!r) return null;
  let gate = {};
  try {
    gate = JSON.parse(String(r.gate_json || "{}"));
  } catch (e) {
    gate = {};
  }
  return {
    id: r.id,
    user_phone: r.user_phone || "",
    session_id: r.session_id || "",
    gate,
    title: r.title || "",
    message_count: Number(r.message_count) || 0,
    last_message_at: Number(r.last_message_at) || 0,
    created_at: Number(r.created_at) || 0,
    updated_at: Number(r.updated_at) || 0,
    status: r.status || "active",
    deleted_at: r.deleted_at != null ? Number(r.deleted_at) : null,
  };
}

export function mapMessageRow(r) {
  if (!r) return null;
  let atts = [];
  try {
    const parsed = JSON.parse(String(r.attachments_json || "[]"));
    atts = Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    atts = [];
  }
  return {
    id: r.id,
    conversation_id: r.conversation_id || "",
    user_phone: r.user_phone || "",
    role: r.role || "",
    content_text: r.content_text || "",
    attachments: atts,
    model_badge: r.model_badge || "",
    created_at: Number(r.created_at) || 0,
    status: r.status || "active",
  };
}

/**
 * 只读查会话归属（不建表、不写库）——给写入口做「前置、零副作用」的组校验（N1）。
 * @returns {Promise<string|null>} owner 手机号；会话不存在返回 null
 */
export async function getConversationOwner(d1, id) {
  if (!d1) return null;
  const sid = String(id || "");
  if (!sid) return null;
  try {
    const row = await d1
      .prepare("SELECT id, user_phone FROM agent_conversation WHERE id = ?")
      .bind(sid)
      .first();
    return row ? String(row.user_phone || "") : null;
  } catch (e) {
    // 表尚未建立时按「不存在」处理
    return null;
  }
}

/**
 * 取（或建）一个会话头。owner 恒为会话手机号；gate_json 存门槛快照。
 * 组校验（N1）：已存在的会话若 owner 不是当前 phone → 拒绝（403）。
 */
export async function ensureConversation(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const userPhone = String(o.user_phone || "").trim();
  if (!userPhone) throw new Error("缺少 user_phone");
  const id = String(o.id || "") || newConversationId();

  if (id) {
    const existing = await d1
      .prepare("SELECT id, user_phone, status FROM agent_conversation WHERE id = ?")
      .bind(id)
      .first();
    if (existing && String(existing.user_phone || "") !== userPhone) {
      const err = new Error("会话归属校验失败");
      err.status = 403;
      err.code = "PHONE_SESSION_MISMATCH";
      throw err;
    }
    if (existing && String(existing.status || "") === "deleted") {
      const err = new Error("会话已删除，不可续写");
      err.status = 410;
      err.code = "CONVERSATION_DELETED";
      throw err;
    }
  }

  const t = nowMs();
  const gateJson = JSON.stringify(o.gate || {});
  const title = String(o.title == null ? "" : o.title).slice(0, 120);

  await d1
    .prepare(
      `INSERT INTO agent_conversation (
        id, user_phone, session_id, gate_json, title,
        message_count, last_message_at, created_at, updated_at, status
      ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 'active')
      ON CONFLICT(id) DO UPDATE SET
        updated_at = excluded.updated_at,
        gate_json = CASE WHEN excluded.gate_json = '{}' THEN agent_conversation.gate_json ELSE excluded.gate_json END,
        title = CASE WHEN agent_conversation.title = '' THEN excluded.title ELSE agent_conversation.title END`
    )
    .bind(
      id,
      userPhone,
      String(o.session_id || "").slice(0, 80),
      gateJson,
      title,
      t,
      t,
      t
    )
    .run();

  return getConversation(d1, id);
}

export async function getConversation(d1, id, opts) {
  await ensureAgentChatTables(d1);
  let sql = "SELECT * FROM agent_conversation WHERE id = ?";
  if (!(opts && opts.include_deleted)) sql += ` AND status = 'active'`;
  const row = await d1
    .prepare(sql)
    .bind(String(id || ""))
    .first();
  return row ? mapConversationRow(row) : null;
}

export async function insertChatMessage(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const id = String(o.id || "") || newMessageId();
  const t = nowMs();
  const attachments = Array.isArray(o.attachments) ? o.attachments : [];
  const attachmentsJson = JSON.stringify(attachments);
  const contentText = String(o.content_text == null ? "" : o.content_text).slice(0, 8000);
  const convId = String(o.conversation_id || "");

  // 幂等：同一 id 重复写（恢复重试等）只刷新内容，不再重复计数
  const ins = await d1
    .prepare(
      `INSERT OR IGNORE INTO agent_message (
        id, conversation_id, user_phone, role, content_text,
        attachments_json, model_badge, created_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
    )
    .bind(
      id,
      convId,
      String(o.user_phone || ""),
      String(o.role || "user"),
      contentText,
      attachmentsJson,
      o.model_badge == null ? null : String(o.model_badge).slice(0, 80),
      t
    )
    .run();
  const inserted = Number((ins && ins.meta && ins.meta.changes) || 0) > 0;

  if (inserted) {
    await d1
      .prepare(
        `UPDATE agent_conversation
         SET message_count = message_count + 1,
             last_message_at = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .bind(t, t, convId)
      .run();
  } else {
    // 已存在：附件为空时保留原附件（恢复重试不带附件也不丢附件）
    await d1
      .prepare(
        `UPDATE agent_message
         SET attachments_json = CASE WHEN ? = '[]' THEN attachments_json ELSE ? END,
             content_text = CASE WHEN ? = '' THEN content_text ELSE ? END,
             model_badge = COALESCE(?, model_badge)
         WHERE id = ?`
      )
      .bind(
        attachmentsJson,
        attachmentsJson,
        contentText,
        contentText,
        o.model_badge == null ? null : String(o.model_badge).slice(0, 80),
        id
      )
      .run();
  }

  return getMessage(d1, id);
}

export async function getMessage(d1, id) {
  await ensureAgentChatTables(d1);
  const row = await d1
    .prepare("SELECT * FROM agent_message WHERE id = ?")
    .bind(String(id || ""))
    .first();
  return row ? mapMessageRow(row) : null;
}

/** 更新单条消息正文（自动转存上下文补全用；截断 ≤8000，返回 changes） */
export async function updateUserMessageContent(d1, id, contentText) {
  await ensureAgentChatTables(d1);
  const rs = await d1
    .prepare("UPDATE agent_message SET content_text = ? WHERE id = ?")
    .bind(String(contentText || "").slice(0, 8000), String(id || ""))
    .run();
  return Number((rs && rs.meta && rs.meta.changes) || 0);
}

/** 仅当当前标题与期望一致时更新标题（上下文补全后同步标题；截断 ≤120，不动时间戳，返回 changes） */
export async function updateConversationTitleIfMatch(d1, id, expectedTitle, newTitle) {
  await ensureAgentChatTables(d1);
  const rs = await d1
    .prepare("UPDATE agent_conversation SET title = ? WHERE id = ? AND title = ?")
    .bind(
      String(newTitle || "").trim().slice(0, 120),
      String(id || ""),
      String(expectedTitle || "")
    )
    .run();
  return Number((rs && rs.meta && rs.meta.changes) || 0);
}

export async function listConversations(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const limit = Math.min(100, Math.max(1, Number(o.limit) || 20));
  const offset = Math.max(0, Number(o.offset) || 0);
  const binds = [];
  let sql = `SELECT * FROM agent_conversation WHERE 1=1`;
  if (o.user_phone) {
    sql += ` AND user_phone = ?`;
    binds.push(String(o.user_phone));
  }
  if (!o.includeDeleted) sql += ` AND status = 'active'`;
  sql += ` ORDER BY updated_at DESC LIMIT ? OFFSET ?`;
  binds.push(limit, offset);
  const rs = await d1.prepare(sql).bind(...binds).all();
  return ((rs && rs.results) || []).map(mapConversationRow);
}

export async function listMessages(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const limit = Math.min(500, Math.max(1, Number(o.limit) || 200));
  const binds = [];
  let sql = `SELECT * FROM agent_message WHERE 1=1`;
  if (o.conversation_id) {
    sql += ` AND conversation_id = ?`;
    binds.push(String(o.conversation_id));
  }
  if (o.user_phone) {
    sql += ` AND user_phone = ?`;
    binds.push(String(o.user_phone));
  }
  if (!o.includeDeleted) sql += ` AND status = 'active'`;
  sql += ` ORDER BY created_at ASC LIMIT ?`;
  binds.push(limit);
  const rs = await d1.prepare(sql).bind(...binds).all();
  return ((rs && rs.results) || []).map(mapMessageRow);
}

/**
 * 最近消息查询（自动转存历史兜底）：按 created_at DESC 取 limit 条再反转为时间正序。
 * before_created_at>0 时仅取该时间之前的消息（排除当前轮）；limit clamp 1..50。
 */
export async function listRecentMessages(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const limit = Math.min(50, Math.max(1, Number(o.limit) || 20));
  const binds = [String(o.conversation_id || "")];
  let sql = `SELECT * FROM agent_message WHERE conversation_id = ? AND status = 'active'`;
  const before = Number(o.before_created_at);
  if (Number.isFinite(before) && before > 0) {
    sql += ` AND created_at < ?`;
    binds.push(before);
  }
  sql += ` ORDER BY created_at DESC LIMIT ?`;
  binds.push(limit);
  const rs = await d1.prepare(sql).bind(...binds).all();
  return (((rs && rs.results) || []).map(mapMessageRow)).reverse();
}

export async function softDeleteConversation(d1, id) {
  await ensureAgentChatTables(d1);
  const sid = String(id || "");
  const t = nowMs();
  await d1
    .prepare(
      `UPDATE agent_message SET status = 'deleted' WHERE conversation_id = ? AND status = 'active'`
    )
    .bind(sid)
    .run();
  const r = await d1
    .prepare(
      `UPDATE agent_conversation SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ? AND status = 'active'`
    )
    .bind(t, t, sid)
    .run();
  return Number((r && r.meta && r.meta.changes) || 0);
}

export async function restoreConversation(d1, id) {
  await ensureAgentChatTables(d1);
  const sid = String(id || "");
  const t = nowMs();
  await d1
    .prepare(
      `UPDATE agent_message SET status = 'active' WHERE conversation_id = ? AND status = 'deleted'`
    )
    .bind(sid)
    .run();
  const r = await d1
    .prepare(
      `UPDATE agent_conversation SET status = 'active', deleted_at = NULL, updated_at = ? WHERE id = ?`
    )
    .bind(t, sid)
    .run();
  return Number((r && r.meta && r.meta.changes) || 0);
}

export async function hardDeleteConversation(d1, id) {
  await ensureAgentChatTables(d1);
  const sid = String(id || "");
  await d1.prepare("DELETE FROM agent_message WHERE conversation_id = ?").bind(sid).run();
  const r = await d1.prepare("DELETE FROM agent_conversation WHERE id = ?").bind(sid).run();
  return Number((r && r.meta && r.meta.changes) || 0);
}

/** 审计写入（超管访问 / 删除 / sweep 全部留痕） */
export async function writeAdminAudit(d1, opts) {
  await ensureAgentChatTables(d1);
  const o = opts || {};
  const id = String(o.id || "") || newMessageId();
  await d1
    .prepare(
      `INSERT OR REPLACE INTO agent_admin_audit (
        id, created_at, admin_phone, action, target_type, target_id,
        cf_connecting_ip, user_agent, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      id,
      nowMs(),
      String(o.admin_phone || "").slice(0, 32),
      String(o.action || "").slice(0, 64),
      String(o.target_type || "").slice(0, 32),
      String(o.target_id || "").slice(0, 128),
      o.ip == null ? null : String(o.ip).slice(0, 64),
      o.user_agent == null ? null : String(o.user_agent).slice(0, 256),
      String(o.note || "").slice(0, 2000)
    )
    .run();
  return id;
}
