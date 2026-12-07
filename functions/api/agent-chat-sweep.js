/**
 * POST /api/agent-chat-sweep
 * body: { dry_run?: boolean, limit?: number(<=200, 默认 50), cursor?: string }
 * headers: X-Maintenance-Secret: <MAINTENANCE_SECRET>
 *
 * 保留清扫（草案 R8 §14 / Q4 / Q5 / S2）：
 * 1) pending QA 保留期：只按 updated_at 判定过期（不读 created_at）→ 软删 → 宽限 7 天 → 硬删
 *    （硬删前查 gold 引用；审计 action=qa_retention_purge）；published 不在范围内。
 * 2) 孤儿附件：R2 上 agent/chat / agent/qa / agent/gold 前缀下，未被任何 D1 行引用、且无有效 stash 的对象 → 删除。
 * 3) 首轮必须 dry_run 观察 legacy / ephemeral 孤儿后再实删（r8_approved 实施约束 #2）。
 */

import { pickD1Binding, pickR2Binding } from "../lib/cloudflare-bindings.js";
import { pickKvBinding } from "../lib/kv-binding.js";
import { ensureAgentChatTables, writeAdminAudit } from "../lib/agent-chat-store.js";
import { ensureAgentQaTables } from "../lib/agent-qa-d1.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const GRACE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const R2_PREFIXES = ["agent/chat/", "agent/qa/", "agent/gold/"];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function readSecret(request, body) {
  const header = String(request.headers.get("X-Maintenance-Secret") || "").trim();
  if (header) return header;
  if (body && body.secret != null) return String(body.secret).trim();
  return "";
}

function retentionMs(env) {
  const days = Number(env.AGENT_QA_RETENTION_DAYS || env.AGENT_RETENTION_DAYS);
  if (!isFinite(days) || days <= 0) return DEFAULT_RETENTION_DAYS * 24 * 3600 * 1000;
  return days * 24 * 3600 * 1000;
}

function parseJsonArray(raw) {
  try {
    const a = JSON.parse(String(raw || "[]"));
    return Array.isArray(a) ? a : [];
  } catch (e) {
    return [];
  }
}

async function referencedR2Keys(d1) {
  const keys = new Set();
  const msgs = await d1
    .prepare("SELECT attachments_json FROM agent_message")
    .all();
  for (const r of (msgs && msgs.results) || []) {
    for (const a of parseJsonArray(r.attachments_json)) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  const qas = await d1
    .prepare(
      "SELECT question_attachments_json, reply_attachments_json FROM agent_enterprise_qa"
    )
    .all();
  for (const r of (qas && qas.results) || []) {
    for (const a of parseJsonArray(r.question_attachments_json).concat(
      parseJsonArray(r.reply_attachments_json)
    )) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  const golds = await d1
    .prepare(
      "SELECT question_attachments_json, reply_attachments_json FROM agent_qa_gold"
    )
    .all();
  for (const r of (golds && golds.results) || []) {
    for (const a of parseJsonArray(r.question_attachments_json).concat(
      parseJsonArray(r.reply_attachments_json)
    )) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  return keys;
}

/**
 * 仍被有效 KV stash 引用的对象（N7：孤儿判定 = 无 D1 引用 **且** 无有效 stash）。
 * stash TTL 24h / ephemeral 900s；staging 孤儿因此在 24h 后自然进入可删集合。
 */
async function stashedR2Keys(kv) {
  const keys = new Set();
  if (!kv || typeof kv.list !== "function") return keys;
  let cursor = "";
  for (let i = 0; i < 20; i++) {
    const opts = { prefix: "hzdv:agent_attach:", limit: 500 };
    if (cursor) opts.cursor = cursor;
    let page = null;
    try {
      page = await kv.list(opts);
    } catch (e) {
      break;
    }
    for (const k of (page && page.keys) || []) {
      const name = String(k.name || "");
      if (!name) continue;
      let raw = null;
      try {
        raw = await kv.get(name);
      } catch (e) {
        continue;
      }
      if (!raw) continue;
      let rec = null;
      try {
        rec = JSON.parse(String(raw));
      } catch (e) {
        rec = null;
      }
      if (!rec || typeof rec !== "object") continue;
      if (String(rec.status || "active") !== "active") continue;
      if (rec.r2_key) keys.add(String(rec.r2_key));
    }
    if (!page || !page.list_complete) break;
    cursor = String(page.cursor || "");
    if (!cursor) break;
  }
  return keys;
}

/** published QA 缺 gold 对象 → 对账清单（N5） */
async function missingGoldObjects(d1, r2) {
  const out = [];
  if (!d1 || !r2) return out;
  const golds = await d1
    .prepare(
      "SELECT id, question_attachments_json, reply_attachments_json FROM agent_qa_gold"
    )
    .all();
  for (const r of (golds && golds.results) || []) {
    const list = parseJsonArray(r.question_attachments_json).concat(
      parseJsonArray(r.reply_attachments_json)
    );
    for (const a of list) {
      const key = a && a.r2_key ? String(a.r2_key) : "";
      if (!key) continue;
      let ok = false;
      try {
        ok = !!(await r2.head(key));
      } catch (e) {
        ok = false;
      }
      if (!ok) out.push({ gold_id: String(r.id || ""), r2_key: key });
    }
  }
  return out;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (e) {
    body = {};
  }

  const expected = String(env.MAINTENANCE_SECRET || "").trim();
  if (!expected || readSecret(request, body) !== expected) {
    return jsonResponse({ success: false, error: "Unauthorized" }, 401);
  }

  const dryRun = body.dry_run === true || body.dryRun === true;
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(body.limit) || DEFAULT_LIMIT));
  const cursor = String(body.cursor || "").trim();
  const adminPhone = String(env.MAINTENANCE_ADMIN_PHONE || "").trim();

  const d1 = pickD1Binding(env);
  if (!d1) return jsonResponse({ success: false, error: "D1 not configured" }, 503);
  const r2 = pickR2Binding(env);

  try {
    await ensureAgentChatTables(d1);
    await ensureAgentQaTables(d1);
  } catch (e) {
    return jsonResponse({ success: false, error: String((e && e.message) || e) }, 500);
  }

  const now = Date.now();
  const keep = retentionMs(env);
  const report = { dry_run: dryRun, retention_days: Math.round(keep / (24 * 3600 * 1000)) };

  // 1) pending QA 保留期（只看 updated_at）
  const expired = await d1
    .prepare(
      `SELECT id, updated_at, deleted_at, review_status, published_gold_id
         FROM agent_enterprise_qa
        WHERE review_status = 'pending'
          AND deleted_at IS NULL
          AND updated_at IS NOT NULL
          AND updated_at < ?
        ORDER BY updated_at ASC
        LIMIT ?`
    )
    .bind(now - keep, limit)
    .all();
  const expiredRows = (expired && expired.results) || [];
  const softDeleted = [];
  const hardDeleted = [];
  const skipped = [];
  for (const row of expiredRows) {
    if (!dryRun) {
      // MF4 刷新点 5：软删 → 重置保留期计时
      await d1
        .prepare(
          "UPDATE agent_enterprise_qa SET deleted_at = ?, updated_at = ? WHERE id = ?"
        )
        .bind(now, now, String(row.id))
        .run();
    }
    softDeleted.push({ id: row.id, updated_at: Number(row.updated_at) || 0 });
  }

  const purgeCandidates = await d1
    .prepare(
      `SELECT id, deleted_at, published_gold_id FROM agent_enterprise_qa
        WHERE deleted_at IS NOT NULL
          AND deleted_at < ?
          AND review_status != 'published'
        LIMIT ?`
    )
    .bind(now - GRACE_MS, limit)
    .all();
  for (const row of (purgeCandidates && purgeCandidates.results) || []) {
    const goldRef = await d1
      .prepare("SELECT id FROM agent_qa_gold WHERE source_qa_id = ? OR id = ? LIMIT 1")
      .bind(String(row.id), String(row.published_gold_id || ""))
      .first();
    if (goldRef) {
      skipped.push({ id: row.id, reason: "gold_referenced" });
      continue;
    }
    if (!dryRun) {
      await d1.prepare("DELETE FROM agent_enterprise_qa WHERE id = ?").bind(String(row.id)).run();
      await writeAdminAudit(d1, {
        admin_phone: adminPhone,
        action: "qa_retention_purge",
        target_type: "qa",
        target_id: String(row.id),
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: "retention_purge",
      }).catch(() => {});
    }
    hardDeleted.push({ id: row.id });
  }
  report.qa = {
    soft_deleted: softDeleted.length,
    hard_deleted: hardDeleted.length,
    skipped,
    sample_soft: softDeleted.slice(0, 20),
    sample_hard: hardDeleted.slice(0, 20),
  };

  // 2) 孤儿附件
  if (r2) {
    const referenced = await referencedR2Keys(d1);
    const kv = pickKvBinding(env);
    // N7：仍被有效 stash 引用的对象不算孤儿
    const stashed = await stashedR2Keys(kv);
    const orphans = [];
    const keptByStash = [];
    let nextCursor = "";
    for (const prefix of R2_PREFIXES) {
      let c = "";
      for (let i = 0; i < 10; i++) {
        const opts = { prefix, limit: 500 };
        if (c) opts.cursor = c;
        let page = null;
        try {
          page = await r2.list(opts);
        } catch (e) {
          break;
        }
        for (const obj of (page && page.objects) || []) {
          const key = String(obj.key || "");
          if (!key) continue;
          if (referenced.has(key)) continue;
          if (stashed.has(key)) {
            keptByStash.push(key);
            continue;
          }
          orphans.push(key);
          if (orphans.length >= limit) break;
        }
        if (!page || !page.truncated || orphans.length >= limit) break;
        c = String(page.cursor || "");
        if (!c) break;
      }
      if (orphans.length >= limit) break;
    }
    let removed = 0;
    if (!dryRun) {
      for (const key of orphans) {
        try {
          await r2.delete(key);
          removed++;
        } catch (e) {
          /* ignore */
        }
      }
      await writeAdminAudit(d1, {
        admin_phone: adminPhone,
        action: "attachment_orphan_purge",
        target_type: "r2",
        target_id: orphans.slice(0, 20).join(","),
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: `removed=${removed}`,
      }).catch(() => {});
    }
    report.attachments = {
      orphans: orphans.length,
      removed,
      kept_by_stash: keptByStash.length,
      sample: orphans.slice(0, 20),
      sample_kept: keptByStash.slice(0, 20),
    };
    // N5 对账清单：published QA 缺 gold 对象
    try {
      const missing = await missingGoldObjects(d1, r2);
      report.gold_reconcile = { missing: missing.length, sample: missing.slice(0, 20) };
    } catch (e) {
      report.gold_reconcile = { error: String((e && e.message) || e) };
    }
    report.cursor = nextCursor;
  } else {
    report.attachments = { skipped: "r2_not_configured" };
  }

  report.ok = true;
  return jsonResponse(report);
}
