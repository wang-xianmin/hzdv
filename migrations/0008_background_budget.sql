-- 后台免费模型 worker 付费预算日帽记账表（agent_background_budget）
-- Cloudflare D1 Console 粘贴执行，或：wrangler d1 execute <DB_NAME> --remote --file=./migrations/0008_background_budget.sql
-- 幂等：可重复执行（CREATE TABLE IF NOT EXISTS）
-- 口径：当日后台任务的付费调用占比帽（3–5%），runs 为当日后台运行次数，
-- paid_calls 为当日已抢占的付费调用次数（条件 UPDATE 原子抢占，失败也计数）。

CREATE TABLE IF NOT EXISTS agent_background_budget (
  day TEXT PRIMARY KEY,
  runs INTEGER NOT NULL DEFAULT 0,
  paid_calls INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);
