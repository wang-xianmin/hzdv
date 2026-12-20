-- 聊天范围话题语义向量列（embeddinggemma 768 维 Float32 的 base64）
-- Cloudflare D1 Console 粘贴执行，或：wrangler d1 execute <DB_NAME> --remote --file=./migrations/0010_chat_scope_topic_embedding.sql
-- 注：ALTER TABLE 重复执行会报错（列已存在时跳过）；运行时 ensureChatScopeTopicTable 会幂等补列。

ALTER TABLE agent_chat_scope_topics ADD COLUMN embedding_b64 TEXT;
