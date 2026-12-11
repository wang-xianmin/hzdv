/**
 * POST /api/agent-attach-upload
 *
 * 企业 Agent 附件上传（multipart）：file + phone + scope=chat|qa + side=q|a + caption
 *                                    + conversation_id/message_id（chat 复用）或 qa_id（qa 复用）
 *
 * 流程顺序写死（草案 R8 §7）：
 *   1) 会话解析（无凭据 → 401 NO_SESSION_PHONE，零副作用）
 *   2) 用户记录全链（USER_NOT_FOUND 401 / ACCOUNT_DISABLED 403 / PHONE_SESSION_MISMATCH 403）
 *   3) 请求 phone 一致性
 *   4) persistEnabled 判定：false 且 scope=qa → 400 QA_SCOPE_EPHEMERAL_REJECTED（任意 side）
 *      false 且 scope=chat → ephemeral（stash 900s，仅 msg: 维度，≤6）
 *   5) M7 五重校验（≤6/msg、≤10MB、5 mimes + magic byte、owner 维度）
 *   6) 计数（维度化枚举去重，满 6 拒）
 *   7) 幂等（仅 active 命中复用；软删命中新建）
 *   8) Q8/S6 门禁（persisted 流 side=a）
 *   9) attachment_id=uuid → R2 put → 维度化 stash → 响应（不含 r2_key）
 */

import { pickD1Binding } from "../lib/cloudflare-bindings.js";
import { pickKvBinding } from "../lib/kv-binding.js";
import { pickR2Binding } from "../lib/cloudflare-bindings.js";
import { requireAgentSession, resolvePersistGate, agentSessionErrorResponse } from "../lib/agent-session.js";
import {
  ATTACH_MAX_PER_MESSAGE,
  ATTACH_MAX_BYTES,
  ATTACH_CAPTION_MAX,
  ATTACH_OCR_MAX,
  ATTACH_STASH_TTL_SEC,
  ATTACH_EPHEMERAL_TTL_SEC,
  ATTACH_SCOPE_CHAT,
  ATTACH_SCOPE_QA,
  ATTACH_SIDE_Q,
  ATTACH_SIDE_A,
  ATTACH_STATUS_ACTIVE,
  REASON_QA_SCOPE_EPHEMERAL_REJECTED,
  attachError,
  buildAttachmentMeta,
  buildAttachmentR2Key,
  chatStashKey,
  chatStashPrefix,
  countAttachmentStash,
  getAttachmentStash,
  listAttachmentStash,
  newAttachmentId,
  nowMs,
  ownerUserHash,
  putAttachmentStash,
  qaStashKey,
  qaStashPrefix,
  stageStashKey,
  stageStashPrefix,
  readImageSize,
  validateAttachmentFile,
} from "../lib/agent-attachments.js";
import { getEnterpriseQa } from "../lib/agent-qa-d1.js";
import { ensureAgentChatTables } from "../lib/agent-chat-store.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(status, code, message, hint) {
  const body = { success: false, error: message, code };
  if (hint) body.hint = hint;
  return jsonResponse(body, status);
}

function formString(form, key) {
  const v = form.get(key);
  return v == null ? "" : String(v).trim();
}

function newId(prefix) {
  const rnd =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "")
      : String(nowMs()) + Math.random().toString(16).slice(2, 10);
  return prefix + rnd;
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method !== "POST") {
    return jsonResponse({ success: false, error: "Method Not Allowed" }, 405);
  }

  let form = null;
  try {
    form = await request.formData();
  } catch (e) {
    return errorResponse(400, "INVALID_MULTIPART", "请求必须是 multipart/form-data");
  }

  const file = form.get("file");
  const phone = formString(form, "phone");
  const scopeRaw = formString(form, "scope") || ATTACH_SCOPE_CHAT;
  const scope = scopeRaw === ATTACH_SCOPE_QA ? ATTACH_SCOPE_QA : ATTACH_SCOPE_CHAT;
  const sideRaw = formString(form, "side") || ATTACH_SIDE_Q;
  const side = sideRaw === ATTACH_SIDE_A ? ATTACH_SIDE_A : ATTACH_SIDE_Q;
  const caption = formString(form, "caption").slice(0, ATTACH_CAPTION_MAX);
  const ocrText = formString(form, "ocr_text").slice(0, ATTACH_OCR_MAX);
  const conversationId = formString(form, "conversation_id");
  const messageId = formString(form, "message_id");
  const qaId = formString(form, "qa_id");

  // 1)+2)+3) 会话 → 用户记录 → 一致性（全前置，零副作用）
  let session = null;
  try {
    session = await requireAgentSession(env, request, { phone });
  } catch (err) {
    return agentSessionErrorResponse(err);
  }

  const d1 = pickD1Binding(env);
  const kv = pickKvBinding(env);
  const r2 = pickR2Binding(env);
  if (!r2) return errorResponse(500, "R2_NOT_CONFIGURED", "R2 not configured");

  // 4) persistEnabled 判定
  const gate = await resolvePersistGate(env, d1, session.user);
  const ephemeral = !gate.enabled;
  if (ephemeral && scope === ATTACH_SCOPE_QA) {
    // R37 观测点：非 gate 账号发 qa scope → 400（老客户端升级前会持续命中；统计 400 量）
    console.warn(
      "[agent-attach] qa scope rejected (ephemeral):",
      String(session.phone || ""),
      "side=" + side,
      "reason=" + (gate.reason || "")
    );
    return errorResponse(
      400,
      REASON_QA_SCOPE_EPHEMERAL_REJECTED,
      "非录制门槛账号不产生 QA 行，qa 附件无持久化意义",
      "请以 chat scope 上传当次 vision 附图"
    );
  }

  // 5) M7 五重校验
  let checked = null;
  try {
    checked = await validateAttachmentFile(file);
  } catch (err) {
    return agentSessionErrorResponse(err);
  }
  if (checked.bytes > ATTACH_MAX_BYTES) {
    return errorResponse(400, "ATTACH_TOO_LARGE", "单文件超过 10MB 上限");
  }

  const owner = session.phone;
  const attachmentId = newAttachmentId();
  const createdAt = nowMs();

  // 8) Q8/S6 门禁（persisted 流 side=a：qa_id 必须存在 + pending + owner-or-ops）
  let qaRow = null;
  if (scope === ATTACH_SCOPE_QA && !ephemeral && side === ATTACH_SIDE_A) {
    if (!qaId) {
      return errorResponse(400, "QA_NOT_FOUND", "缺少 qa_id");
    }
    if (!d1) return errorResponse(500, "D1_NOT_CONFIGURED", "D1 not configured");
    qaRow = await getEnterpriseQa(d1, qaId);
    if (!qaRow) return errorResponse(400, "QA_NOT_FOUND", "QA 不存在");
    const status = String(qaRow.review_status || "pending");
    if (status === "published") {
      return errorResponse(403, "QA_PUBLISHED_FORBID_ATTACH", "已发布的 QA 不可再补附件");
    }
    if (status !== "pending") {
      return errorResponse(403, "QA_NOT_PENDING_FORBID_ATTACH", "仅 pending 的 QA 可补附件");
    }
    const isOps = (session.user.typeMask & 0x01) !== 0 || (session.user.typeMask & 0x04) !== 0 || (session.user.typeMask & 0x08) !== 0;
    if (!isOps && String(qaRow.user_phone || "") !== owner) {
      return errorResponse(403, "QA_FORBIDDEN", "无权操作该 QA");
    }
  }
  // side=q：QA 行必须尚不存在（否则不能落 staging）
  if (scope === ATTACH_SCOPE_QA && !ephemeral && side === ATTACH_SIDE_Q && qaId && d1) {
    const existing = await getEnterpriseQa(d1, qaId).catch(() => null);
    if (existing) {
      return errorResponse(
        403,
        "QA_EXISTS_FORBID_ATTACH",
        "该 qa_id 已存在 QA 行，请改用 side=a 补附件"
      );
    }
  }

  // 维度键
  let stashPrefix = "";
  let stashKey = "";
  let r2Key = "";
  let sortOrder = 1;
  let dimId = "";
  let staged = false;
  if (scope === ATTACH_SCOPE_QA) {
    dimId = qaId || newId("qa");
    if (side === ATTACH_SIDE_Q) {
      // side=q：QA 行尚未存在 → 落 staging（N2：全部 copy 成功后才 insert QA）
      staged = true;
      stashPrefix = stageStashPrefix(dimId);
      const used = await countAttachmentStash(kv, stashPrefix);
      sortOrder = used + 1;
      stashKey = stageStashKey(dimId, attachmentId);
      r2Key = buildAttachmentR2Key({
        scope: ATTACH_SCOPE_QA,
        side,
        staging: true,
        stage_id: dimId,
        attachment_id: attachmentId,
        sort_order: sortOrder,
        ext: checked.ext,
      });
    } else {
      stashPrefix = qaStashPrefix(dimId, side);
      const used = await countAttachmentStash(kv, stashPrefix);
      sortOrder = used + 1;
      stashKey = qaStashKey(dimId, side, attachmentId);
      r2Key = buildAttachmentR2Key({
        scope: ATTACH_SCOPE_QA,
        side,
        qa_id: dimId,
        attachment_id: attachmentId,
        sort_order: sortOrder,
        ext: checked.ext,
      });
    }
  } else {
    dimId = messageId || newId("ms");
    stashPrefix = chatStashPrefix(dimId);
    const used = await countAttachmentStash(kv, stashPrefix);
    sortOrder = used + 1;
    stashKey = chatStashKey(dimId, attachmentId);
    const userHash = await ownerUserHash(owner);
    r2Key = buildAttachmentR2Key({
      scope: ATTACH_SCOPE_CHAT,
      user_hash: userHash,
      conversation_id: conversationId || "",
      message_id: dimId,
      attachment_id: attachmentId,
      sort_order: sortOrder,
      ext: checked.ext,
    });
  }

  // 6) 计数上限（维度内 ≤6，deleted 不计）
  const activeCount = await countAttachmentStash(kv, stashPrefix);
  if (activeCount >= ATTACH_MAX_PER_MESSAGE) {
    return errorResponse(
      400,
      "ATTACH_LIMIT_EXCEEDED",
      `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`,
      "请先删除多余附件"
    );
  }

  // 7) 幂等：同维度同 sha256 且仍 active → 复用（软删的不复用）
  const existingKeys = await listAttachmentStash(kv, stashPrefix);
  for (const key of existingKeys) {
    const rec = await getAttachmentStash(kv, key);
    if (!rec) continue;
    if (String(rec.status || ATTACH_STATUS_ACTIVE) !== ATTACH_STATUS_ACTIVE) continue;
    if (String(rec.sha256 || "") !== checked.sha256) continue;
    if (ephemeral) {
      if (rec.ephemeral !== true) continue;
    } else if (rec.ephemeral === true) {
      continue;
    }
    if (scope === ATTACH_SCOPE_QA && String(rec.side || ATTACH_SIDE_Q) !== side) continue;
    return jsonResponse({
      success: true,
      reused: true,
      attachment_id: rec.attachment_id,
      scope: rec.scope,
      side: rec.side,
      sort_order: rec.sort_order,
      conversation_id: rec.conversation_id || "",
      message_id: rec.message_id || "",
      qa_id: rec.qa_id || "",
      mime: rec.mime,
      bytes: rec.bytes,
      width: rec.width,
      height: rec.height,
      caption: rec.caption || "",
      ocr_text: rec.ocr_text || "",
      truncated: !!rec.truncated,
      ephemeral: false,
      phone: owner,
    });
  }

  // 9) R2 put → stash
  const size = readImageSize(new Uint8Array(checked.buffer), checked.mime);
  try {
    await r2.put(r2Key, checked.buffer, {
      httpMetadata: { contentType: checked.mime },
    });
  } catch (e) {
    return errorResponse(500, "R2_PUT_FAILED", String((e && e.message) || e));
  }

  const truncated = ocrText.length >= ATTACH_OCR_MAX || caption.length >= ATTACH_CAPTION_MAX;
  const rec = {
    attachment_id: attachmentId,
    r2_key: r2Key,
    mime: checked.mime,
    bytes: checked.bytes,
    sha256: checked.sha256,
    caption,
    ocr_text: ocrText,
    truncated: truncated || false,
    source: "user",
    sort_order: sortOrder,
    created_at: createdAt,
    status: ATTACH_STATUS_ACTIVE,
    scope,
    side: scope === ATTACH_SCOPE_QA ? side : "",
    owner,
    ephemeral,
    staged: !!staged,
    conversation_id: scope === ATTACH_SCOPE_CHAT ? conversationId || "" : "",
    message_id: scope === ATTACH_SCOPE_CHAT ? dimId : "",
    qa_id: scope === ATTACH_SCOPE_QA ? dimId : "",
  };
  if (size) {
    rec.width = size.width;
    rec.height = size.height;
  }

  await putAttachmentStash(
    kv,
    stashKey,
    rec,
    ephemeral ? ATTACH_EPHEMERAL_TTL_SEC : ATTACH_STASH_TTL_SEC
  );

  return jsonResponse({
    success: true,
    attachment_id: attachmentId,
    scope,
    side: scope === ATTACH_SCOPE_QA ? side : undefined,
    sort_order: sortOrder,
    conversation_id: scope === ATTACH_SCOPE_CHAT ? conversationId || "" : undefined,
    message_id: scope === ATTACH_SCOPE_CHAT ? dimId : undefined,
    qa_id: scope === ATTACH_SCOPE_QA ? dimId : undefined,
    mime: checked.mime,
    bytes: checked.bytes,
    width: rec.width,
    height: rec.height,
    caption,
    ocr_text: ocrText,
    truncated: !!rec.truncated,
    ephemeral,
    staged: !!staged,
    phone: owner,
  });
}
