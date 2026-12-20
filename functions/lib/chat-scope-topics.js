/**
 * 聊天范围话题（超管勾选维护）：命中话题的已登录用户对话可落库并自动转存 QA。
 * 表 agent_chat_scope_topics 幂等建表；匹配只读，异常 fail-open 返回未命中不阻断聊天。
 */
import { normalizeCompanyRefs } from "./company-profile.js";

export const CHAT_SCOPE_TOPICS_TABLE = "agent_chat_scope_topics";

export const CHAT_SCOPE_TOPIC_SQL = `
CREATE TABLE IF NOT EXISTS agent_chat_scope_topics (
  id TEXT PRIMARY KEY,
  topic TEXT NOT NULL,
  keywords_json TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

export const CHAT_SCOPE_TOPIC_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_agent_chat_scope_enabled
  ON agent_chat_scope_topics (enabled)`;

/** 归一化口径与 normalizeQuestion(normalizeCompanyRefs(text)) 一致（本地实现避免循环依赖） */
export function normalizeChatScopeText(text) {
  return String(normalizeCompanyRefs(text) || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .replace(/[吗呢啊吧呀哦嘛]+$/u, "");
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/** 话题校验：trim 必填，最大 500 字符 */
export function validateChatScopeTopic(topic) {
  const t = String(topic || "").trim();
  if (!t) throw badRequest("topic required");
  if (t.length > 500) throw badRequest("topic too long (max 500)");
  return t;
}

/**
 * keywords 归一化：支持数组或逗号/顿号/换行分隔字符串 → 去重数组，
 * 每个最大 100 字符、最多 20 个（超出抛 400）。
 */
export function normalizeChatScopeKeywords(input) {
  let parts = [];
  if (Array.isArray(input)) {
    parts = input.flatMap((v) => String(v || "").split(/[,，、\n]/));
  } else if (input != null) {
    parts = String(input).split(/[,，、\n]/);
  }
  const seen = new Set();
  const out = [];
  for (const raw of parts) {
    const kw = String(raw || "").trim();
    if (!kw) continue;
    if (kw.length > 100) throw badRequest("keyword too long (max 100)");
    if (seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
    if (out.length > 20) throw badRequest("too many keywords (max 20)");
  }
  return out;
}

function parseEnabled(raw, fallback) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  if (raw === true || raw === 1 || raw === "1") return 1;
  if (raw === false || raw === 0 || raw === "0") return 0;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw badRequest("enabled must be 0 or 1");
  return n !== 0 ? 1 : 0;
}

function parseKeywordsJson(raw) {
  if (Array.isArray(raw)) return raw.map((v) => String(v));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch (e) {
    return [];
  }
}

function mapTopicRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    topic: r.topic || "",
    keywords: parseKeywordsJson(r.keywords_json),
    enabled: Number(r.enabled) !== 0,
    created_by: r.created_by || "",
    created_at: Number(r.created_at) || 0,
    updated_at: Number(r.updated_at) || 0,
  };
}

export async function ensureChatScopeTopicTable(d1) {
  if (!d1) return false;
  await d1.prepare(CHAT_SCOPE_TOPIC_SQL).run();
  await d1.prepare(CHAT_SCOPE_TOPIC_INDEX_SQL).run();
  return true;
}

async function selectTopicById(d1, id) {
  const row = await d1
    .prepare(
      "SELECT id, topic, keywords_json, enabled, created_by, created_at, updated_at FROM agent_chat_scope_topics WHERE id = ?"
    )
    .bind(String(id || ""))
    .first();
  return mapTopicRow(row);
}

export async function listChatScopeTopics(d1) {
  await ensureChatScopeTopicTable(d1);
  const rs = await d1
    .prepare(
      "SELECT id, topic, keywords_json, enabled, created_by, created_at, updated_at FROM agent_chat_scope_topics ORDER BY created_at ASC, id ASC"
    )
    .all();
  return ((rs && rs.results) || []).map(mapTopicRow).filter(Boolean);
}

function genTopicId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return "cst" + Date.now().toString(36) + Math.random().toString(16).slice(2, 12);
}

export async function saveChatScopeTopic(d1, input) {
  await ensureChatScopeTopicTable(d1);
  const o = input || {};
  const topic = validateChatScopeTopic(o.topic);
  const keywords = normalizeChatScopeKeywords(o.keywords);
  const enabled = parseEnabled(o.enabled, 1);
  const id = String(o.id || "").trim() || genTopicId();
  if (!id || id.length > 80) throw badRequest("invalid id");
  const now = Date.now();
  await d1
    .prepare(
      "INSERT INTO agent_chat_scope_topics (id, topic, keywords_json, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    )
    .bind(
      id,
      topic,
      JSON.stringify(keywords),
      enabled,
      String(o.created_by || "").slice(0, 80),
      now,
      now
    )
    .run();
  return selectTopicById(d1, id);
}

export async function updateChatScopeTopic(d1, id, patch) {
  await ensureChatScopeTopicTable(d1);
  const existing = await selectTopicById(d1, id);
  if (!existing) return null;
  const p = patch || {};
  const topic =
    p.topic !== undefined ? validateChatScopeTopic(p.topic) : existing.topic;
  const keywords =
    p.keywords !== undefined
      ? normalizeChatScopeKeywords(p.keywords)
      : existing.keywords;
  const enabled =
    p.enabled !== undefined ? parseEnabled(p.enabled, existing.enabled ? 1 : 0) : existing.enabled ? 1 : 0;
  await d1
    .prepare(
      "UPDATE agent_chat_scope_topics SET topic = ?, keywords_json = ?, enabled = ?, updated_at = ? WHERE id = ?"
    )
    .bind(topic, JSON.stringify(keywords), enabled, Date.now(), String(id || ""))
    .run();
  return selectTopicById(d1, id);
}

export async function setChatScopeTopicEnabled(d1, id, enabledRaw) {
  await ensureChatScopeTopicTable(d1);
  const existing = await selectTopicById(d1, id);
  if (!existing) return null;
  const enabled = parseEnabled(enabledRaw, existing.enabled ? 1 : 0);
  await d1
    .prepare("UPDATE agent_chat_scope_topics SET enabled = ?, updated_at = ? WHERE id = ?")
    .bind(enabled, Date.now(), String(id || ""))
    .run();
  return selectTopicById(d1, id);
}

export async function deleteChatScopeTopic(d1, id) {
  await ensureChatScopeTopicTable(d1);
  const rs = await d1
    .prepare("DELETE FROM agent_chat_scope_topics WHERE id = ?")
    .bind(String(id || ""))
    .run();
  return Number((rs && rs.meta && rs.meta.changes) || 0) > 0;
}

/**
 * 聊天范围匹配（只读）：仅 enabled=1 话题；topic 相等或（长度>=2 时）被包含，
 * 或任一长度>=2 的归一化关键词被消息包含。返回确定性首个匹配。
 * D1 不可用/表不存在/查询异常一律返回 {matched:false,error?}，不阻断聊天。
 */
export async function getChatScopeMatch(d1, message) {
  const msgNorm = normalizeChatScopeText(message);
  if (!msgNorm) return { matched: false };
  if (!d1) return { matched: false, error: "no_binding" };
  try {
    const rs = await d1
      .prepare(
        "SELECT id, topic, keywords_json, enabled FROM agent_chat_scope_topics WHERE enabled = 1 ORDER BY created_at ASC, id ASC"
      )
      .all();
    for (const row of (rs && rs.results) || []) {
      if (!row || Number(row.enabled) === 0) continue;
      const topicNorm = normalizeChatScopeText(row.topic);
      if (
        topicNorm &&
        (topicNorm === msgNorm ||
          (topicNorm.length >= 2 && msgNorm.includes(topicNorm)))
      ) {
        return {
          matched: true,
          topic_id: String(row.id || ""),
          topic: String(row.topic || ""),
          via: "topic",
        };
      }
      for (const kw of parseKeywordsJson(row.keywords_json)) {
        const kwNorm = normalizeChatScopeText(kw);
        if (kwNorm.length >= 2 && msgNorm.includes(kwNorm)) {
          return {
            matched: true,
            topic_id: String(row.id || ""),
            topic: String(row.topic || ""),
            via: "keyword",
            keyword: String(kw),
          };
        }
      }
    }
    return { matched: false };
  } catch (e) {
    return { matched: false, error: String((e && e.message) || e) };
  }
}
