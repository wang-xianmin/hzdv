-- 聊天范围话题表（超管勾选维护；命中话题的已登录用户对话可落库并自动转存）
-- Cloudflare D1 Console 粘贴执行，或：wrangler d1 execute <DB_NAME> --remote --file=./migrations/0009_chat_scope_topics.sql
-- 幂等：可重复执行（CREATE TABLE / INDEX IF NOT EXISTS）

CREATE TABLE IF NOT EXISTS agent_chat_scope_topics (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_chat_scope_enabled
  ON agent_chat_scope_topics (enabled);
