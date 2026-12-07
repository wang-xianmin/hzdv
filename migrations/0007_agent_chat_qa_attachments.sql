-- 企业 Agent 会话大表 + QA 附件（草案 R8 §6 / D1 / R2）
-- Cloudflare D1 Console 粘贴执行，或：wrangler d1 execute <DB_NAME> --remote --file=./migrations/0007_agent_chat_qa_attachments.sql
-- 幂等：可重复执行（CREATE TABLE IF NOT EXISTS / ADD COLUMN 重复会报错，需要时按 PRAGMA 判断）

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
);

CREATE INDEX IF NOT EXISTS idx_agent_conv_user_updated
  ON agent_conversation (user_phone, updated_at DESC);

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
);

CREATE INDEX IF NOT EXISTS idx_agent_msg_conv_created
  ON agent_message (conversation_id, created_at);

CREATE INDEX IF NOT EXISTS idx_agent_msg_user_created
  ON agent_message (user_phone, created_at DESC);

-- 审计表：id 用 TEXT（uuid），不参与 AUTOINCREMENT 序列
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
);

CREATE INDEX IF NOT EXISTS idx_agent_audit_created
  ON agent_admin_audit (created_at DESC);

-- QA / gold 双附件列（D3 对称）+ 软删列（Q5）+ 保留期计时列（MF1：现网无此列）
ALTER TABLE agent_enterprise_qa ADD COLUMN question_attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_enterprise_qa ADD COLUMN reply_attachments_json   TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_enterprise_qa ADD COLUMN deleted_at INTEGER;
ALTER TABLE agent_enterprise_qa ADD COLUMN updated_at INTEGER;

-- 回填：老行 updated_at 以 created_at 起算（否则保留期判定会立刻命中过期）
UPDATE agent_enterprise_qa SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE agent_qa_gold ADD COLUMN question_attachments_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE agent_qa_gold ADD COLUMN reply_attachments_json   TEXT NOT NULL DEFAULT '[]';
