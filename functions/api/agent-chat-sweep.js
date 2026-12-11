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
import {
  ensureAgentChatTables,
  writeAdminAudit,
  softDeleteConversation,
  hardDeleteConversation,
} from "../lib/agent-chat-store.js";
import { ensureAgentQaTables } from "../lib/agent-qa-d1.js";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const GRACE_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const R2_PREFIXES = ["agent/chat/", "agent/qa/", "agent/gold/"];
const D1_PAGE = 500;
const D1_PAGE_MAX_PAGES = 500;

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

function assertD1(rs, label) {
  if (!rs || rs.success === false) {
    throw new Error(`${label}:D1_QUERY_FAILED`);
  }
  return rs;
}

async function pageD1Rows(d1, sql, bindValues = []) {
  const out = [];
  let offset = 0;
  for (let page = 0; page < D1_PAGE_MAX_PAGES; page++) {
    const rs = assertD1(
      await d1.prepare(`${sql} LIMIT ? OFFSET ?`).bind(...bindValues, D1_PAGE, offset),
      sql.slice(0, 40)
    );
    const rows = rs.results || [];
    out.push(...rows);
    if (rows.length < D1_PAGE) return out;
    offset += rows.length;
  }
  throw new Error("D1_PAGE_LIMIT_EXCEEDED");
}

async function referencedR2Keys(d1) {
  const keys = new Set();
  const msgs = await pageD1Rows(d1, "SELECT attachments_json FROM agent_message ORDER BY id");
  for (const r of msgs) {
    for (const a of parseJsonArray(r.attachments_json)) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  const qas = await pageD1Rows(
    d1,
    "SELECT question_attachments_json, reply_attachments_json FROM agent_enterprise_qa ORDER BY id"
  );
  for (const r of qas) {
    for (const a of parseJsonArray(r.question_attachments_json).concat(
      parseJsonArray(r.reply_attachments_json)
    )) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  const golds = await pageD1Rows(
    d1,
    "SELECT question_attachments_json, reply_attachments_json FROM agent_qa_gold ORDER BY id"
  );
  for (const r of golds) {
    for (const a of parseJsonArray(r.question_attachments_json).concat(
      parseJsonArray(r.reply_attachments_json)
    )) {
      if (a && a.r2_key) keys.add(String(a.r2_key));
    }
  }
  return keys;
}

async function r2HasAnyObject(r2, prefixes) {
  for (const prefix of prefixes) {
    const page = await r2.list({ prefix, limit: 1 });
    if (page && page.objects && page.objects.length) return true;
  }
  return false;
}

/**
 * 仍被有效 KV stash 引用的对象（N7：孤儿判定 = 无 D1 引用 **且** 无有效 stash）。
 * stash TTL 24h / ephemeral 900s；staging 孤儿因此在 24h 后自然进入可删集合。
 */
async function stashedR2Keys(kv) {
  const keys = new Set();
  if (!kv || typeof kv.list !== "function") {
    throw new Error("KV_STASH_LIST_UNAVAILABLE");
  }
  let cursor = "";
  for (let i = 0; i < 20; i++) {
    const opts = { prefix: "hzdv:agent_attach:", limit: 500 };
    if (cursor) opts.cursor = cursor;
    let page = null;
    try {
      page = await kv.list(opts);
    } catch (e) {
      throw new Error(`KV_STASH_LIST_FAILED:${String((e && e.message) || e)}`);
    }
    for (const k of (page && page.keys) || []) {
      const name = String(k.name || "");
      if (!name) continue;
      let raw = null;
      try {
        raw = await kv.get(name);
      } catch (e) {
        throw new Error(`KV_STASH_GET_FAILED:${name}:${String((e && e.message) || e)}`);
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

/** 对账：gold 缺 R2 对象 + published QA 缺 gold 行（双向） */
async function goldReconcile(d1, r2) {
  const missing_objects = [];
  const missing_gold_rows = [];
  if (!d1 || !r2) return { missing_objects, missing_gold_rows };
  const golds = await pageD1Rows(
    d1,
    "SELECT id, question_attachments_json, reply_attachments_json FROM agent_qa_gold ORDER BY id"
  );
  for (const r of golds) {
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
      if (!ok) missing_objects.push({ gold_id: String(r.id || ""), r2_key: key });
    }
  }
  const published = await pageD1Rows(
    d1,
    "SELECT id, published_gold_id FROM agent_enterprise_qa WHERE review_status = 'published' ORDER BY id"
  );
  for (const r of published) {
    const qaId = String(r.id || "");
    const gid = String(r.published_gold_id || "").trim();
    if (!gid) {
      missing_gold_rows.push({ qa_id: qaId, reason: "no_published_gold_id" });
      continue;
    }
    const row = await d1.prepare("SELECT id FROM agent_qa_gold WHERE id = ?").bind(gid).first();
    if (!row) missing_gold_rows.push({ qa_id: qaId, published_gold_id: gid, reason: "gold_row_missing" });
  }
  return { missing_objects, missing_gold_rows };
}

function parsePurgeCursor(raw) {
  if (!raw || !String(raw).startsWith("purge:")) {
    return { deleted_at: 0, id: "" };
  }
  const parts = String(raw).slice(6).split("|");
  return { deleted_at: Number(parts[0]) || 0, id: String(parts[1] || "") };
}

function parseConvPurgeCursor(raw) {
  if (!raw || !String(raw).startsWith("conv_purge:")) {
    return { deleted_at: 0, id: "" };
  }
  const parts = String(raw).slice(11).split("|");
  return { deleted_at: Number(parts[0]) || 0, id: String(parts[1] || "") };
}

function parseR2Cursor(raw) {
  if (!raw || !String(raw).startsWith("r2:")) return { prefix: "", list_cursor: "" };
  const rest = String(raw).slice(3);
  const idx = rest.indexOf("|");
  if (idx < 0) return { prefix: rest, list_cursor: "" };
  return { prefix: rest.slice(0, idx), list_cursor: rest.slice(idx + 1) };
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
  const purgeCursorRaw = String(body.purge_cursor || "").trim();
  const convPurgeCursorRaw = String(body.conv_purge_cursor || "").trim();
  const r2CursorRaw = String(body.r2_cursor || body.cursor || "").trim();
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
  const expired = assertD1(
    await d1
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
      .bind(now - keep, limit),
    "qa_expired"
  );
  const expiredRows = expired.results || [];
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

  const purgeAfter = parsePurgeCursor(purgeCursorRaw);
  const purgeCandidates = assertD1(
    await d1
      .prepare(
        `SELECT id, deleted_at, published_gold_id FROM agent_enterprise_qa
          WHERE deleted_at IS NOT NULL
            AND deleted_at < ?
            AND review_status != 'published'
            AND (
              ? = 0
              OR deleted_at > ?
              OR (deleted_at = ? AND id > ?)
            )
          ORDER BY deleted_at ASC, id ASC
          LIMIT ?`
      )
      .bind(
        now - GRACE_MS,
        purgeAfter.deleted_at,
        purgeAfter.deleted_at,
        purgeAfter.deleted_at,
        purgeAfter.id,
        limit
      ),
    "qa_purge"
  );
  let nextPurgeCursor = "";
  const purgeRows = purgeCandidates.results || [];
  if (purgeRows.length >= limit) {
    const last = purgeRows[purgeRows.length - 1];
    nextPurgeCursor = `purge:${Number(last.deleted_at) || 0}|${String(last.id || "")}`;
  }
  for (const row of purgeRows) {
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
    next_purge_cursor: nextPurgeCursor,
  };

  // 1b) 会话大表保留期（仅 conversation.updated_at；消息随会话软删/硬删）
  const convPurgeAfter = parseConvPurgeCursor(convPurgeCursorRaw);
  const convExpired = assertD1(
    await d1
      .prepare(
        `SELECT id, updated_at FROM agent_conversation
          WHERE status = 'active'
            AND updated_at IS NOT NULL
            AND updated_at < ?
          ORDER BY updated_at ASC
          LIMIT ?`
      )
      .bind(now - keep, limit),
    "conv_expired"
  );
  const convSoftDeleted = [];
  for (const row of convExpired.results || []) {
    if (!dryRun) await softDeleteConversation(d1, String(row.id));
    convSoftDeleted.push({ id: row.id, updated_at: Number(row.updated_at) || 0 });
  }
  const convPurgeCandidates = assertD1(
    await d1
      .prepare(
        `SELECT id, deleted_at FROM agent_conversation
          WHERE status = 'deleted'
            AND deleted_at IS NOT NULL
            AND deleted_at < ?
            AND (
              ? = 0
              OR deleted_at > ?
              OR (deleted_at = ? AND id > ?)
            )
          ORDER BY deleted_at ASC, id ASC
          LIMIT ?`
      )
      .bind(
        now - GRACE_MS,
        convPurgeAfter.deleted_at,
        convPurgeAfter.deleted_at,
        convPurgeAfter.deleted_at,
        convPurgeAfter.id,
        limit
      ),
    "conv_purge"
  );
  let nextConvPurgeCursor = "";
  const convPurgeRows = convPurgeCandidates.results || [];
  if (convPurgeRows.length >= limit) {
    const last = convPurgeRows[convPurgeRows.length - 1];
    nextConvPurgeCursor = `conv_purge:${Number(last.deleted_at) || 0}|${String(last.id || "")}`;
  }
  const convHardDeleted = [];
  for (const row of convPurgeRows) {
    if (!dryRun) {
      await hardDeleteConversation(d1, String(row.id));
      await writeAdminAudit(d1, {
        admin_phone: adminPhone,
        action: "agent_retention_purge",
        target_type: "conversation",
        target_id: String(row.id),
        ip: request.headers.get("cf-connecting-ip") || "",
        user_agent: request.headers.get("user-agent") || "",
        note: "retention_purge",
      }).catch(() => {});
    }
    convHardDeleted.push({ id: row.id });
  }
  report.conversations = {
    soft_deleted: convSoftDeleted.length,
    hard_deleted: convHardDeleted.length,
    sample_soft: convSoftDeleted.slice(0, 20),
    sample_hard: convHardDeleted.slice(0, 20),
    next_conv_purge_cursor: nextConvPurgeCursor,
  };

  // 2) 孤儿附件
  if (r2) {
    let referenced;
    try {
      referenced = await referencedR2Keys(d1);
    } catch (e) {
      return jsonResponse({ success: false, ok: false, error: String((e && e.message) || e) }, 500);
    }
    const kv = pickKvBinding(env);
    let stashed;
    try {
      stashed = await stashedR2Keys(kv);
    } catch (e) {
      return jsonResponse({ success: false, ok: false, error: String((e && e.message) || e) }, 500);
    }
    const orphans = [];
    const keptByStash = [];
    let nextR2Cursor = "";
    const r2Resume = parseR2Cursor(r2CursorRaw);
    const prefixOrder =
      r2Resume.prefix && R2_PREFIXES.indexOf(r2Resume.prefix) >= 0
        ? R2_PREFIXES.slice(R2_PREFIXES.indexOf(r2Resume.prefix))
        : R2_PREFIXES;
    let resumeListCursor = r2Resume.list_cursor || "";
    for (const prefix of prefixOrder) {
      let c = prefix === prefixOrder[0] ? resumeListCursor : "";
      let lastTruncatedThisPrefix = null;
      for (let i = 0; i < 50; i++) {
        const opts = { prefix, limit: 500 };
        if (c) opts.cursor = c;
        let page = null;
        try {
          page = await r2.list(opts);
        } catch (e) {
          return jsonResponse(
            { success: false, ok: false, error: `R2_LIST_FAILED:${String((e && e.message) || e)}` },
            500
          );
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
        if (page && page.truncated && page.cursor) {
          lastTruncatedThisPrefix = { prefix, cursor: String(page.cursor) };
        }
        if (!page || !page.truncated || orphans.length >= limit) break;
        c = String(page.cursor || "");
        if (!c) break;
      }
      if (orphans.length >= limit) {
        if (lastTruncatedThisPrefix) {
          nextR2Cursor = `r2:${lastTruncatedThisPrefix.prefix}|${lastTruncatedThisPrefix.cursor}`;
        }
        break;
      }
      resumeListCursor = "";
    }
    let removed = 0;
    if (!dryRun && orphans.length) {
      if (referenced.size === 0) {
        const hasR2 = await r2HasAnyObject(r2, R2_PREFIXES);
        if (hasR2) {
          return jsonResponse(
            {
              success: false,
              ok: false,
              error: "REFERENCE_SET_EMPTY_R2_HAS_OBJECTS",
              dry_run: false,
            },
            409
          );
        }
      }
      for (const key of orphans) {
        try {
          await r2.delete(key);
          removed++;
        } catch (e) {
          return jsonResponse(
            {
              success: false,
              ok: false,
              error: `R2_DELETE_FAILED:${key}:${String((e && e.message) || e)}`,
            },
            500
          );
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
    try {
      const rec = await goldReconcile(d1, r2);
      report.gold_reconcile = {
        missing_objects: rec.missing_objects.length,
        missing_gold_rows: rec.missing_gold_rows.length,
        sample_objects: rec.missing_objects.slice(0, 20),
        sample_gold_rows: rec.missing_gold_rows.slice(0, 20),
      };
    } catch (e) {
      report.gold_reconcile = { error: String((e && e.message) || e) };
    }
    report.r2_cursor = nextR2Cursor;
    report.purge_cursor = nextPurgeCursor;
  } else {
    report.attachments = { skipped: "r2_not_configured" };
  }

  report.ok = true;
  return jsonResponse(report);
}
