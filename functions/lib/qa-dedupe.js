/**
 * 企业问答判重（向量找候选 + LLM 裁判）、合并重复、彻底删除
 */
import { embedTexts, pickAiBinding, deleteQaGoldVectors, indexQaGold } from "./catalog-vectorize.js";
import { getEnterpriseQa, getQaGold, qaEmbeddingText } from "./agent-qa-d1.js";
import { normalizeQuestion, notifyDevTeamOfNewQuestion, forgetQaCode } from "./wx-notify.js";
import { COMPANY_REF_HINT_ZH, normalizeCompanyRefs } from "./company-profile.js";
import { pickR2Binding, pickD1Binding } from "./cloudflare-bindings.js";
import { pickKvBinding } from "./kv-binding.js";
import { runBackgroundModelTask } from "./background-worker.js";
import { writeAdminAudit } from "./agent-chat-store.js";

function d1Ok(rs, what) {
  if (!rs || rs.success === false) {
    throw new Error(`D1_${what}_failed:${String((rs && rs.error) || "unknown")}`);
  }
  return rs;
}

/** 审计 note：数组先 slice 再 stringify；超长时退化为仍可 JSON.parse 的摘要 */
export function buildAuditNote(fields, maxLen = 480) {
  const r2_failed = (fields.r2_failed || []).slice(0, 10);
  const vector_errors = (fields.vector_errors || []).slice(0, 10);
  const errors = (fields.errors || []).slice(0, 10);
  let body = Object.assign({}, fields, { r2_failed, vector_errors, errors });
  let s = JSON.stringify(body);
  if (s.length <= maxLen) return s;
  for (let n = 9; n >= 0; n--) {
    body = Object.assign({}, fields, {
      r2_failed: (fields.r2_failed || []).slice(0, n),
      vector_errors: (fields.vector_errors || []).slice(0, n),
      errors: (fields.errors || []).slice(0, n),
    });
    s = JSON.stringify(body);
    if (s.length <= maxLen) return s;
  }
  const summary = {
    truncated: true,
    counts: {
      r2_failed: (fields.r2_failed || []).length,
      vector_errors: (fields.vector_errors || []).length,
      errors: (fields.errors || []).length,
    },
  };
  if (fields.gold_deleted != null) summary.gold_deleted = fields.gold_deleted;
  if (fields.r2_deleted != null) summary.r2_deleted = fields.r2_deleted;
  if (fields.ok != null) summary.ok = fields.ok;
  if (fields.error) summary.error = String(fields.error).slice(0, 160);
  s = JSON.stringify(summary);
  if (s.length > maxLen) {
    return JSON.stringify({
      truncated: true,
      counts: summary.counts,
      gold_deleted: fields.gold_deleted,
      r2_deleted: fields.r2_deleted,
    });
  }
  return s;
}

function attachmentListsHaveR2Key(...lists) {
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (a && String(a.r2_key || "").trim()) return true;
    }
  }
  return false;
}

/** list + delete R2 前缀下对象；失败项写入 failed，不静默 */
async function purgeR2Prefix(r2, prefix) {
  const deleted = [];
  const failed = [];
  if (!r2) {
    failed.push({ key: prefix, error: "R2_NOT_CONFIGURED" });
    return { deleted, failed };
  }
  let c = "";
  for (let i = 0; i < 100; i++) {
    const opts = { prefix, limit: 500 };
    if (c) opts.cursor = c;
    let page;
    try {
      page = await r2.list(opts);
    } catch (e) {
      failed.push({ key: prefix, error: String((e && e.message) || e) });
      break;
    }
    for (const obj of (page && page.objects) || []) {
      const key = String(obj.key || "");
      if (!key) continue;
      try {
        await r2.delete(key);
        deleted.push(key);
      } catch (e) {
        failed.push({ key, error: String((e && e.message) || e) });
      }
    }
    if (!page || !page.truncated) break;
    c = String(page.cursor || "");
    if (!c) break;
  }
  return { deleted, failed };
}

/** 删除前解关联：published_gold_id / gold 激活态 / source_qa_id */
async function disassociateQaBeforeDelete(d1, qa) {
  const t = Date.now();
  const qaId = String(qa.id);
  d1Ok(
    await d1
      .prepare(
        `UPDATE agent_enterprise_qa SET
           published_gold_id = NULL,
           review_status = CASE WHEN review_status = 'published' THEN 'pending' ELSE review_status END,
           updated_at = ?
         WHERE id = ?`
      )
      .bind(t, qaId)
      .run(),
    "qa_disassociate"
  );
  const pgid = String(qa.published_gold_id || "");
  if (pgid) {
    d1Ok(
      await d1
        .prepare("UPDATE agent_qa_gold SET is_active = 0, updated_at = ? WHERE id = ?")
        .bind(t, pgid)
        .run(),
      "gold_deactivate"
    );
  }
  d1Ok(
    await d1
      .prepare("UPDATE agent_qa_gold SET source_qa_id = NULL, updated_at = ? WHERE source_qa_id = ?")
      .bind(t, qaId)
      .run(),
    "gold_clear_source"
  );
}

/** 单条消息附件上限（S5 同口径：agent-attachments.js ATTACH_MAX_PER_MESSAGE） */
const ATTACH_MAX_PER_MESSAGE = 6;
const QA_SIDE_Q = "q";
const QA_SIDE_A = "a";

const CANDIDATE_SCAN_LIMIT = 500;
const BACKFILL_LIMIT = 50;
const TOPK = 3;
const MIN_SIM = 0.5;
const VARIANTS_MAX = 50;

export function encodeEmbedding(vec) {
  const bytes = new Uint8Array(new Float32Array(vec).buffer);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

export function decodeEmbedding(b64) {
  const s = atob(String(b64 || ""));
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return Array.from(new Float32Array(bytes.buffer));
}

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

async function backfillEmbeddings(d1, ai) {
  const rs = await d1
    .prepare(
      "SELECT id, question, question_attachments_json FROM agent_enterprise_qa WHERE q_embed IS NULL AND deleted_at IS NULL ORDER BY created_at DESC LIMIT ?"
    )
    .bind(BACKFILL_LIMIT)
    .all();
  const rows = ((rs && rs.results) || []).filter((r) => String(r.question || "").trim());
  if (!rows.length) return 0;
  // M6：嵌入文本 = 用户文本 + caption/OCR 摘要
  const vecs = await embedTexts(ai, rows.map((r) => normalizeCompanyRefs(qaEmbeddingText(r))));
  for (let i = 0; i < rows.length; i++) {
    await d1
      .prepare("UPDATE agent_enterprise_qa SET q_embed = ? WHERE id = ?")
      .bind(encodeEmbedding(vecs[i]), rows[i].id)
      .run();
  }
  return rows.length;
}

export function buildJudgePrompt(question, cands) {
  const lines = cands.map((c, i) => i + 1 + ". " + c.question).join("\n");
  return (
    "你在给企业网站的客户问题去重。判断【新问题】是否和下面某条【已有问题】在问同一件事" +
    "（换个说法、同义词、口语化都算同一件事；但问得更具体、范围不同、多问了别的方面，都不算）。\n" +
    COMPANY_REF_HINT_ZH +
    "本企业是自动化设备与系统集成商：『案例』『成功项目』『做过的系统集成』『项目经验』是同一类；" +
    "『产品』『设备』是同一类；『方案』『解决方案』是同一类。" +
    "对同一类笼统地问『有哪些』『有没有』『介绍一下』，都算同一件事（只要没限定行业、型号、价格等具体条件）。\n" +
    "【新问题】" + question + "\n【已有问题】\n" + lines + "\n" +
    "只输出一个数字：相同的那条的序号；都不相同输出 0。"
  );
}

/**
 * LLM 裁判：走后台 worker（免费优先 + 3–5% 付费帽，KV 只读）。
 * deps 可注入 { d1, runBackgroundModelTask } 便于测试；失败一律返回 pick=-1 不抛错，
 * 不影响 QA 落库（调用方原 try/catch 行为保持）。
 */
export async function judgeSame(env, question, cands, deps) {
  try {
    const run = (deps && deps.runBackgroundModelTask) || runBackgroundModelTask;
    const res = await run(env, {
      kv: pickKvBinding(env),
      d1: (deps && deps.d1) || pickD1Binding(env),
      messages: [{ role: "user", content: buildJudgePrompt(question, cands) }],
      temperature: 0,
      maxTokens: 512,
      timeoutMs: 15000,
      validateText: (t) => /\d+/.test(String(t || "")),
      taskName: "qa_dedupe_judge",
    });
    if (!res || res.ok === false || !String(res.text || "").trim()) {
      return {
        pick: -1,
        error: String((res && res.error) || "worker_failed"),
      };
    }
    const txt = String(res.text || "").trim();
    const m = txt.match(/\d+/);
    if (!m) return { pick: -1, error: "bad_output:" + txt.slice(0, 40) };
    return { pick: Number(m[0]) };
  } catch (e) {
    return { pick: -1, error: String((e && e.message) || e) };
  }
}

/**
 * @returns {Promise<{ dupOf: string, method: string, candidates?: {id:string,question:string,sim:number}[], error?: string }>}
 */
export async function findDuplicateQa(env, d1, qa) {
  const id = String(qa.id);
  const ai = pickAiBinding(env);
  if (ai) {
    await backfillEmbeddings(d1, ai).catch((e) =>
      console.warn("[qa-dedupe] backfill failed:", e && e.message ? e.message : e)
    );
  }
  const rs = await d1
    .prepare(
      "SELECT id, question, q_embed FROM agent_enterprise_qa WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?"
    )
    .bind(CANDIDATE_SCAN_LIMIT)
    .all();
  const rows = (rs && rs.results) || [];
  const self = rows.find((r) => r.id === id);
  const others = rows.filter((r) => r.id !== id);

  const norm = normalizeQuestion(normalizeCompanyRefs(qa.question));
  const exact = norm
    ? others.find((r) => normalizeQuestion(normalizeCompanyRefs(r.question)) === norm)
    : null;
  if (exact) return { dupOf: exact.id, method: "exact" };

  if (!self || !self.q_embed) return { dupOf: "", method: ai ? "no_embed" : "no_ai" };
  const v = decodeEmbedding(self.q_embed);
  const cands = others
    .filter((r) => r.q_embed)
    .map((r) => ({ id: r.id, question: r.question, sim: cosine(v, decodeEmbedding(r.q_embed)) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, TOPK);
  if (!cands.length || cands[0].sim < MIN_SIM) return { dupOf: "", method: "far", candidates: cands };

  const j = await judgeSame(env, qa.question, cands, { d1 });
  if (j.pick >= 1 && j.pick <= cands.length) {
    return { dupOf: cands[j.pick - 1].id, method: "llm", candidates: cands };
  }
  return { dupOf: "", method: j.pick === 0 ? "llm_new" : "llm_error", candidates: cands, error: j.error };
}

/**
 * 附件去重键：sha256 优先（S4：软删重传 → 新 attachment_id 同内容），退化 attachment_id。
 */
export function attachDedupKey(a) {
  const sha = String((a && a.sha256) || "").trim();
  if (sha) return "sha:" + sha;
  return "aid:" + String((a && a.attachment_id) || "");
}

/** 软删附件不计入上限、不参与合流（S4：deleted 不进计数不展示） */
export function isActiveAttachment(a) {
  return String((a && a.status) || "active") !== "deleted";
}

/** 从 R2 键解析 side（agent/qa/{qa_id}/{side}/…）；解析不到用列口径兜底 */
export function sideFromR2Key(key, fallback) {
  const m = /^agent\/qa\/[^/]+\/([^/]+)\//.exec(String(key || ""));
  if (m && (m[1] === QA_SIDE_Q || m[1] === QA_SIDE_A)) return m[1];
  return String(fallback || QA_SIDE_Q);
}

/** 合流目标键：agent/qa/{keep_id}/{side}/{n}_{attachment_id}.{ext}（copy 保留 side 前缀） */
export function mergedQaR2Key(keepId, side, attachment, ext) {
  const n = Number((attachment && attachment.sort_order) || 1) || 1;
  const aid = String((attachment && attachment.attachment_id) || "");
  const e = String(ext || "bin").replace(/[^\w]/g, "") || "bin";
  return `agent/qa/${String(keepId || "")}/${String(side || QA_SIDE_Q)}/${n}_${aid}.${e}`;
}

/** R2 复制 + 终态校验（head → get 兜底）；失败抛错（调用方放弃合流，不丢附件） */
async function copyAttachmentObject(r2, src, dest, mime) {
  const obj = await r2.get(src);
  if (!obj) throw new Error(`附件源对象不存在：${src}`);
  const buf = await obj.arrayBuffer();
  await r2.put(dest, buf, {
    httpMetadata: { contentType: String(mime || "application/octet-stream") },
  });
  let exists = false;
  try {
    exists = !!(await r2.head(dest));
  } catch (e) {
    exists = false;
  }
  if (!exists) {
    try {
      exists = !!(await r2.get(dest));
    } catch (e) {
      exists = false;
    }
  }
  if (!exists) throw new Error(`附件复制校验失败：${dest}`);
  return buf;
}

/**
 * 分 side 附件合流计划（MF-NEW1 / 草案 S3 / 验收 #13）：
 * - q 侧 = question_attachments_json，a 侧 = reply_attachments_json；两侧独立计数
 * - 单侧上限 6：某一侧已满 → 该侧不合（skipped_over_limit），另一侧照合
 * - 去重：sha256 优先，退化 attachment_id（重复内容只留一份）
 * - copy 目标保留 side 前缀：agent/qa/{keep_id}/{side}/{n}_{attachment_id}.{ext}
 * - 软删附件不计入上限、不参与合流
 * 纯函数（无 I/O），便于自测；实际复制由 mergeQaInto 执行。
 * @returns {{list: object[], copies: object[], stats: object}}
 */
export function planAttachmentMerge(keepList, dupList, side, keepId, opts) {
  const o = opts || {};
  const max = Number(o.max || ATTACH_MAX_PER_MESSAGE) || ATTACH_MAX_PER_MESSAGE;
  const list = Array.isArray(keepList) ? keepList.slice() : [];
  const dup = Array.isArray(dupList) ? dupList : [];
  const stats = {
    side: String(side || QA_SIDE_Q),
    added: 0,
    deduped: 0,
    skipped_over_limit: 0,
    skipped_inactive: 0,
    skipped_no_key: 0,
    kept: list.length,
  };
  const copies = [];
  const seen = new Set();
  for (const a of list) seen.add(attachDedupKey(a));
  let active = list.filter(isActiveAttachment).length;
  for (const a of dup) {
    if (!a || typeof a !== "object") continue;
    if (!isActiveAttachment(a)) {
      stats.skipped_inactive++;
      continue;
    }
    const key = attachDedupKey(a);
    if (seen.has(key)) {
      stats.deduped++;
      continue;
    }
    if (active >= max) {
      stats.skipped_over_limit++;
      continue;
    }
    const src = String(a.r2_key || "");
    if (!src) {
      stats.skipped_no_key++;
      continue;
    }
    const s = sideFromR2Key(src, side);
    const ext = (src.split(".").pop() || "bin").replace(/[^\w]/g, "") || "bin";
    const order = active + 1;
    const dest = mergedQaR2Key(
      keepId,
      s,
      { attachment_id: a.attachment_id, sort_order: order },
      ext
    );
    copies.push({
      src,
      dest,
      mime: String(a.mime || ""),
      attachment_id: String(a.attachment_id || ""),
      side: s,
    });
    list.push(Object.assign({}, a, { r2_key: dest, sort_order: order, status: "active" }));
    seen.add(key);
    active++;
    stats.added++;
  }
  stats.kept = list.length;
  return { list, copies, stats };
}

export async function mergeQaInto(env, d1, keepId, dup, opts) {
  const keep = await getEnterpriseQa(d1, keepId);
  if (!keep) return { merged: false };
  const dupId = String((dup && dup.id) || "");
  const q = String((dup && dup.question) || "").trim();
  const variants = keep.q_variants.slice();
  if (q && q !== keep.question && variants.indexOf(q) < 0) variants.push(q);

  // MF-NEW1：分 side 合流附件（先做；复制失败 → 放弃合流，dup 行保留 → 附件不丢）
  let dupQ = (dup && dup.question_attachments) || [];
  let dupA = (dup && dup.reply_attachments) || [];
  if (dupId) {
    const dupRow = await getEnterpriseQa(d1, dupId).catch(() => null);
    if (dupRow) {
      dupQ = dupRow.question_attachments || [];
      dupA = dupRow.reply_attachments || [];
    }
  }
  const qPlan = planAttachmentMerge(keep.question_attachments, dupQ, QA_SIDE_Q, keep.id);
  const aPlan = planAttachmentMerge(keep.reply_attachments, dupA, QA_SIDE_A, keep.id);
  if (qPlan.copies.length || aPlan.copies.length) {
    const r2 = pickR2Binding(env);
    if (!r2) return { merged: false, error: "R2_NOT_CONFIGURED" };
    try {
      for (const c of qPlan.copies.concat(aPlan.copies)) {
        await copyAttachmentObject(r2, c.src, c.dest, c.mime);
      }
    } catch (e) {
      console.warn(
        "[qa-dedupe] merge attachment copy failed (keep dup row):",
        e && e.message ? e.message : e
      );
      return { merged: false, error: "attach_merge_failed" };
    }
  }

  const kv = pickKvBinding(env);
  const dupDelete = await deleteEnterpriseQaFully(env, d1, kv, dupId);
  if (!dupDelete.deleted) {
    return {
      merged: false,
      error: dupDelete.error || "merge_dup_delete_failed",
      dup_delete: dupDelete,
    };
  }

  const mergeAuditNote = buildAuditNote({
    gold_deleted: dupDelete.gold_deleted,
    r2_deleted: dupDelete.r2_deleted,
    r2_failed: dupDelete.r2_failed,
    vector_errors: dupDelete.vector_errors,
    errors: dupDelete.errors,
  });
  await writeAdminAudit(d1, {
    admin_phone: String((env && env.MAINTENANCE_ADMIN_PHONE) || "qa-dedupe-merge"),
    action: "qa_merge_delete",
    target_type: "qa",
    target_id: dupId,
    ip: "",
    user_agent: "",
    note: mergeAuditNote,
  }).catch(() => {});

  // MF4 刷新点：merge 必须刷新 keep.updated_at（保留期计时重置）
  const now = Date.now();
  await d1
    .prepare(
      "UPDATE agent_enterprise_qa SET ask_count = COALESCE(ask_count, 1) + 1, q_variants = ?, last_asked_at = ?, updated_at = ?, question_attachments_json = ?, reply_attachments_json = ? WHERE id = ?"
    )
    .bind(
      JSON.stringify(variants.slice(-VARIANTS_MAX)),
      Number(dup && dup.created_at) || now,
      now,
      JSON.stringify(qPlan.list),
      JSON.stringify(aPlan.list),
      keep.id
    )
    .run();

  let gold_error = "";
  // skipGoldUpdate（auto-transfer 传入）：语义合并命中已发布 QA 时不 UPDATE gold、不 indexQaGold
  if (keep.published_gold_id && q && !(opts && opts.skipGoldUpdate)) {
    const gold = await getQaGold(d1, keep.published_gold_id);
    if (gold && gold.is_active && q !== gold.question_canonical && gold.question_variants.indexOf(q) < 0) {
      const gv = gold.question_variants.concat([q]).slice(-VARIANTS_MAX);
      await d1
        .prepare("UPDATE agent_qa_gold SET question_variants = ?, updated_at = ? WHERE id = ?")
        .bind(JSON.stringify(gv), Date.now(), gold.id)
        .run();
      try {
        await indexQaGold(env, { ...gold, question_variants: gv });
      } catch (e) {
        gold_error = String((e && e.message) || e);
      }
    }
  }
  return {
    merged: true,
    keep: keep.id,
    ask_count: keep.ask_count + 1,
    gold_error,
    attachments: { q: qPlan.stats, a: aPlan.stats },
    dup_delete: dupDelete,
    audit_note: "merge_dup_delete",
  };
}

export async function processNewQa(env, kv, d1, qa, opts) {
  if (!qa || !d1) return { skipped: "no_binding" };
  let dup;
  try {
    dup = await findDuplicateQa(env, d1, qa);
  } catch (e) {
    dup = { dupOf: "", method: "error", error: String((e && e.message) || e) };
  }
  const sims = (dup.candidates || []).map((c) => Math.round(c.sim * 1000) / 1000);

  const writeWxTrace = async (action, fields) => {
    try {
      await writeAdminAudit(d1, {
        admin_phone: String((env && env.MAINTENANCE_ADMIN_PHONE) || "wx-notify"),
        action,
        target_type: "qa",
        target_id: String(qa.id),
        ip: "",
        user_agent: "",
        note: buildAuditNote(fields),
      });
    } catch (e) {
      console.error(
        "[qa-dedupe] wx_notify audit failed",
        action,
        String((e && e.message) || e),
      );
    }
  };

  if (dup.dupOf) {
    await writeWxTrace("wx_notify_skipped_dup", {
      dupOf: String(dup.dupOf),
      method: String(dup.method || ""),
    });
    const merged = await mergeQaInto(env, d1, dup.dupOf, qa, opts);
    return { dedupe: dup.method, sims, ...merged };
  }

  await writeWxTrace("wx_notify_call_before", {
    answer_mode: String(qa.answer_mode || ""),
    wx_code: qa.wx_code ? String(qa.wx_code) : "",
    question_len: String(qa.question || "").length,
  });

  const t0 = Date.now();
  let notify;
  let threw = "";
  try {
    notify = await notifyDevTeamOfNewQuestion(env, kv, d1, qa);
  } catch (e) {
    threw = String((e && e.message) || e);
    throw e;
  } finally {
    const fields = { elapsed_ms: Date.now() - t0 };
    if (threw) {
      fields.error = threw;
    } else if (notify && typeof notify === "object") {
      if (notify.skipped) fields.skipped = String(notify.skipped);
      if (notify.code != null) fields.code = String(notify.code);
      fields.sent = notify.sent != null ? notify.sent : 0;
      fields.recipients = notify.recipients != null ? notify.recipients : 0;
      const failed = notify.failed;
      if (Array.isArray(failed) && failed.length) fields.failed = failed.slice(0, 10);
    }
    await writeWxTrace("wx_notify_call_after", fields);
  }

  return { dedupe: dup.method, sims, error: dup.error, notify };
}

export async function deleteEnterpriseQaFully(env, d1, kv, id) {
  const qa = await getEnterpriseQa(d1, id, { include_deleted: true });
  if (!qa) {
    return { deleted: 0, gold_deleted: 0, vector_errors: [], r2_deleted: 0, r2_failed: [] };
  }
  const r2 = pickR2Binding(env);
  const errors = [];
  const vector_errors = [];
  const r2_failed = [];
  let r2_deleted = 0;
  let gold_deleted = 0;

  const pgid = String(qa.published_gold_id || "");
  let goldIds;
  try {
    const goldRs = d1Ok(
      await d1
        .prepare("SELECT id FROM agent_qa_gold WHERE source_qa_id = ? OR id = ?")
        .bind(String(qa.id), pgid)
        .all(),
      "gold_list"
    );
    goldIds = new Set();
    for (const r of goldRs.results || []) {
      if (r && r.id) goldIds.add(String(r.id));
    }
    if (pgid) goldIds.add(pgid);
  } catch (e) {
    return {
      deleted: 0,
      gold_deleted: 0,
      vector_errors: [],
      r2_deleted: 0,
      r2_failed: [],
      error: String((e && e.message) || e),
    };
  }

  try {
    await disassociateQaBeforeDelete(d1, qa);
  } catch (e) {
    return {
      deleted: 0,
      gold_deleted: 0,
      vector_errors: [],
      r2_deleted: 0,
      r2_failed: [],
      error: String((e && e.message) || e),
    };
  }

  for (const goldId of goldIds) {
    const gold = await getQaGold(d1, goldId);
    if (gold) {
      try {
        await deleteQaGoldVectors(env, gold);
      } catch (e) {
        const msg = String((e && e.message) || e);
        vector_errors.push(msg);
        errors.push(`vector:${goldId}:${msg}`);
      }
    }
    if (
      r2 &&
      gold &&
      attachmentListsHaveR2Key(gold.question_attachments, gold.reply_attachments)
    ) {
      const pur = await purgeR2Prefix(r2, `agent/gold/${goldId}/`);
      r2_deleted += pur.deleted.length;
      for (const f of pur.failed) {
        r2_failed.push(f);
        errors.push(`r2_gold:${f.key}:${f.error}`);
      }
    }
    try {
      d1Ok(await d1.prepare("DELETE FROM agent_qa_gold WHERE id = ?").bind(goldId).run(), "gold_delete");
      gold_deleted++;
    } catch (e) {
      errors.push(`gold_row:${goldId}:${String((e && e.message) || e)}`);
    }
  }

  if (r2 && attachmentListsHaveR2Key(qa.question_attachments, qa.reply_attachments)) {
    const qaPur = await purgeR2Prefix(r2, `agent/qa/${String(qa.id)}/`);
    r2_deleted += qaPur.deleted.length;
    for (const f of qaPur.failed) {
      r2_failed.push(f);
      errors.push(`r2_qa:${f.key}:${f.error}`);
    }
  }

  if (kv && qa.wx_code) {
    try {
      await forgetQaCode(kv, qa.wx_code);
    } catch (e) {
      errors.push(`kv_wx_code:${String((e && e.message) || e)}`);
    }
  }

  let deleted = 0;
  try {
    const del = d1Ok(
      await d1.prepare("DELETE FROM agent_enterprise_qa WHERE id = ?").bind(String(qa.id)).run(),
      "qa_delete"
    );
    deleted = Number((del && del.meta && del.meta.changes) || 0);
  } catch (e) {
    return {
      deleted: 0,
      gold_deleted,
      vector_errors,
      r2_deleted,
      r2_failed,
      error: String((e && e.message) || e),
      errors,
    };
  }

  const out = { deleted, gold_deleted, vector_errors, r2_deleted, r2_failed };
  if (errors.length) out.errors = errors;
  return out;
}
