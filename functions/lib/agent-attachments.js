/**
 * 附件（图片/PDF）元数据与 R2/KV 落点契约。
 *
 * 依据草案 R8（§2 / §5 / §7 / M7 / P3 / Q2 / Q3 / Q6 / S5）：
 * - 字节进 R2，D1 只存元数据（attachments_json），禁止长期 base64。
 * - 单条消息附件数 ≤ 6；单文件 ≤ 10MB；5 种 mime + magic-byte 校验。
 * - KV stash 按「维度键」存一份临时指针（计数/幂等/晋升判定都靠它），持久 24h / ephemeral 900s。
 * - attachments_json 契约字段固定：attachment_id / r2_key / mime / bytes / sha256 / width? / height? /
 *   caption / ocr_text? / source / sort_order / created_at / status / truncated?
 */

export const ATTACH_MAX_PER_MESSAGE = 6;
export const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
export const ATTACH_CAPTION_MAX = 500;
export const ATTACH_OCR_MAX = 2000;
export const ATTACH_STASH_TTL_SEC = 24 * 3600;
export const ATTACH_EPHEMERAL_TTL_SEC = 900;

export const ATTACH_STATUS_ACTIVE = "active";
export const ATTACH_STATUS_DELETED = "deleted";

export const ATTACH_SCOPE_CHAT = "chat";
export const ATTACH_SCOPE_QA = "qa";
export const ATTACH_SCOPE_GOLD = "gold";

export const ATTACH_SIDE_Q = "q";
export const ATTACH_SIDE_A = "a";

export const REASON_QA_SCOPE_EPHEMERAL_REJECTED = "QA_SCOPE_EPHEMERAL_REJECTED";
export const REASON_ATTACH_EPHEMERAL_REJECTED = "ATTACH_EPHEMERAL_REJECTED";
export const REASON_ATTACH_LIMIT = "ATTACH_LIMIT_EXCEEDED";
export const REASON_ATTACH_TOO_LARGE = "ATTACH_TOO_LARGE";
export const REASON_ATTACH_MIME = "ATTACH_MIME_NOT_ALLOWED";
export const REASON_ATTACH_EMPTY = "ATTACH_EMPTY";
/** stash 缺失/过期（M2：拒绝写 QA / 拒绝晋升） */
export const REASON_ATTACH_STASH_MISSING = "ATTACH_STASH_MISSING";
/** scope 不匹配（qa 行不引用 chat 附件 / chat 不引用 qa 附件） */
export const REASON_ATTACH_SCOPE_MISMATCH = "ATTACH_SCOPE_MISMATCH";

/** 允许的 mime → 扩展名 / magic byte 前缀 */
const MIME_RULES = [
  { mime: "image/jpeg", ext: "jpg", magic: [[0xff, 0xd8, 0xff]] },
  { mime: "image/png", ext: "png", magic: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]] },
  { mime: "image/gif", ext: "gif", magic: [[0x47, 0x49, 0x46, 0x38]] },
  { mime: "image/webp", ext: "webp", magic: [[0x52, 0x49, 0x46, 0x46]], riff: true },
  { mime: "application/pdf", ext: "pdf", magic: [[0x25, 0x50, 0x44, 0x46]] },
];

export function attachError(status, code, message, hint) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  if (hint) err.hint = hint;
  return err;
}

export function nowMs() {
  return Date.now();
}

export function newAttachmentId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return "at" + String(nowMs()) + Math.random().toString(16).slice(2, 10);
}

/** 字符串 sha256 hex */
export async function sha256HexOfString(text) {
  const bytes = new TextEncoder().encode(String(text == null ? "" : text));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, "0");
  return out;
}

/** 字节 sha256 hex */
export async function sha256HexOfBytes(buffer) {
  const view = new Uint8Array(buffer);
  const digest = await crypto.subtle.digest("SHA-256", view);
  const d = new Uint8Array(digest);
  let out = "";
  for (let i = 0; i < d.length; i++) out += d[i].toString(16).padStart(2, "0");
  return out;
}

/** owner 维度：sha256(会话手机号)[:16]（D2） */
export async function ownerUserHash(phone) {
  const hex = await sha256HexOfString(String(phone == null ? "" : phone));
  return hex.slice(0, 16);
}

function bytesStartWith(bytes, prefix) {
  if (!bytes || bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

/**
 * mime + magic byte 嗅探（不看客户端声明，只信字节；声明不一致以字节为准）。
 * @param {Uint8Array} bytes 文件头
 * @param {string} declaredMime 客户端声明
 */
export function sniffAttachmentMime(bytes, declaredMime) {
  const head = bytes || new Uint8Array(0);
  for (const rule of MIME_RULES) {
    for (const magic of rule.magic) {
      if (!bytesStartWith(head, magic)) continue;
      if (rule.riff) {
        // WEBP: "RIFF"...."WEBP"
        if (head.length >= 12) {
          const tag = String.fromCharCode(head[8], head[9], head[10], head[11]);
          if (tag !== "WEBP") continue;
        }
      }
      return { mime: rule.mime, ext: rule.ext };
    }
  }
  const declared = String(declaredMime || "").trim().toLowerCase();
  const allowed = MIME_RULES.find((r) => r.mime === declared);
  if (allowed) {
    throw attachError(
      400,
      REASON_ATTACH_MIME,
      "文件类型与内容不符",
      "仅支持 jpeg/png/webp/gif/pdf"
    );
  }
  return null;
}

/** 校验上传文件：大小 + mime + magic byte */
export async function validateAttachmentFile(file, buffer) {
  if (!file) throw attachError(400, REASON_ATTACH_EMPTY, "缺少文件");
  const bytes = buffer || (await file.arrayBuffer());
  const view = new Uint8Array(bytes);
  if (!view.length) throw attachError(400, REASON_ATTACH_EMPTY, "上传文件为空");
  if (view.length > ATTACH_MAX_BYTES) {
    throw attachError(
      400,
      REASON_ATTACH_TOO_LARGE,
      "单文件超过 10MB 上限",
      "请压缩后再上传"
    );
  }
  const sniffed = sniffAttachmentMime(view, file.type);
  if (!sniffed) {
    throw attachError(
      400,
      REASON_ATTACH_MIME,
      "不支持的文件类型",
      "仅支持 jpeg/png/webp/gif/pdf"
    );
  }
  const sha256 = await sha256HexOfBytes(view);
  return {
    mime: sniffed.mime,
    ext: sniffed.ext,
    bytes: view.length,
    sha256,
    buffer: bytes,
  };
}

/** R2 对象键（Q3）：带 attachment_id，绝不覆盖同名文件 */
export function buildAttachmentR2Key(opts) {
  const scope = String((opts && opts.scope) || ATTACH_SCOPE_CHAT);
  const side = String((opts && opts.side) || ATTACH_SIDE_Q);
  const ext = String((opts && opts.ext) || "bin").replace(/[^\w]/g, "") || "bin";
  const aid = String((opts && opts.attachment_id) || "at");
  const n = Number((opts && opts.sort_order) || 1);
  if (scope === ATTACH_SCOPE_QA) {
    const qaId = String((opts && opts.qa_id) || "");
    if (opts && opts.staging) {
      return `agent/qa/_stage/${String((opts && opts.stage_id) || "stage")}/${side}/${n}_${aid}.${ext}`;
    }
    return `agent/qa/${qaId}/${side}/${n}_${aid}.${ext}`;
  }
  if (scope === ATTACH_SCOPE_GOLD) {
    const goldId = String((opts && opts.gold_id) || "");
    return `agent/gold/${goldId}/${n}_${aid}.${ext}`;
  }
  const userHash = String((opts && opts.user_hash) || "");
  const convId = String((opts && opts.conversation_id) || "");
  const msgId = String((opts && opts.message_id) || "");
  return `agent/chat/${userHash}/${convId}/${msgId}/${n}_${aid}.${ext}`;
}

/** KV stash 维度键（Q3 / S5） */
export function chatStashPrefix(messageId) {
  return `hzdv:agent_attach:msg:${String(messageId || "")}:`;
}
export function chatStashKey(messageId, attachmentId) {
  return `${chatStashPrefix(messageId)}${String(attachmentId || "")}`;
}
export function qaStashPrefix(qaId, side) {
  return `hzdv:agent_attach:qa:${String(qaId || "")}:${String(side || ATTACH_SIDE_Q)}:`;
}
export function qaStashKey(qaId, side, attachmentId) {
  return `${qaStashPrefix(qaId, side)}${String(attachmentId || "")}`;
}
export function stageStashPrefix(stageId) {
  return `hzdv:agent_attach:stage:${String(stageId || "")}:`;
}
export function stageStashKey(stageId, attachmentId) {
  return `${stageStashPrefix(stageId)}${String(attachmentId || "")}`;
}
export function goldStashPrefix(goldId) {
  return `hzdv:agent_attach:gold:${String(goldId || "")}:`;
}
export function goldStashKey(goldId, attachmentId) {
  return `${goldStashPrefix(goldId)}${String(attachmentId || "")}`;
}

/** 写 stash */
export async function putAttachmentStash(kv, key, value, ttlSec) {
  if (!kv) return;
  await kv.put(key, JSON.stringify(value), {
    expirationTtl: ttlSec || ATTACH_STASH_TTL_SEC,
  });
}

/** 读 stash */
export async function getAttachmentStash(kv, key) {
  if (!kv) return null;
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    const obj = JSON.parse(String(raw));
    return obj && typeof obj === "object" ? obj : null;
  } catch (e) {
    return null;
  }
}

/** 维度内枚举（KV list；KV 无 list 能力时退化为空） */
export async function listAttachmentStash(kv, prefix) {
  if (!kv || typeof kv.list !== "function") return [];
  const out = [];
  let cursor = "";
  for (let i = 0; i < 10; i++) {
    const opts = { prefix: String(prefix || "") };
    if (cursor) opts.cursor = cursor;
    let page = null;
    try {
      page = await kv.list(opts);
    } catch (e) {
      break;
    }
    const keys = (page && page.keys) || [];
    for (const k of keys) out.push(String(k.name || ""));
    if (!page || !page.list_complete) break;
    cursor = String(page.cursor || "");
    if (!cursor) break;
  }
  return out;
}

/** 维度内有效（active）附件数 */
export async function countAttachmentStash(kv, prefix) {
  const keys = await listAttachmentStash(kv, prefix);
  if (!keys.length) return 0;
  let n = 0;
  for (const key of keys) {
    const rec = await getAttachmentStash(kv, key);
    if (!rec) continue;
    if (String(rec.status || ATTACH_STATUS_ACTIVE) !== ATTACH_STATUS_ACTIVE) continue;
    n++;
  }
  return n;
}

/** 读图片尺寸（png/gif/jpeg 尽力解析；webp/pdf 省略） */
export function readImageSize(bytes, mime) {
  const b = bytes || new Uint8Array(0);
  try {
    if (mime === "image/png" && b.length >= 24) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (mime === "image/gif" && b.length >= 10) {
      return {
        width: b[6] | (b[7] << 8),
        height: b[8] | (b[9] << 8),
      };
    }
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const marker = b[i + 1];
        const len = (b[i + 2] << 8) | b[i + 3];
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        ) {
          return {
            height: (b[i + 5] << 8) | b[i + 6],
            width: (b[i + 7] << 8) | b[i + 8],
          };
        }
        i += 2 + Math.max(2, len);
      }
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

/** 构建 attachments_json 契约项（N6 / P7 / Q3） */
export function buildAttachmentMeta(input) {
  const src = input || {};
  const captionRaw = String(src.caption == null ? "" : src.caption);
  const ocrRaw = src.ocr_text != null ? String(src.ocr_text) : "";
  let truncated = !!src.truncated;
  if (captionRaw.length > ATTACH_CAPTION_MAX) truncated = true;
  if (ocrRaw.length > ATTACH_OCR_MAX) truncated = true;
  const meta = {
    attachment_id: String(src.attachment_id || ""),
    r2_key: String(src.r2_key || ""),
    mime: String(src.mime || ""),
    bytes: Number(src.bytes) || 0,
    sha256: String(src.sha256 || ""),
    caption: captionRaw.slice(0, ATTACH_CAPTION_MAX),
    source: String(src.source || "user"),
    sort_order: Number(src.sort_order) || 1,
    created_at: Number(src.created_at) || nowMs(),
    status: String(src.status || ATTACH_STATUS_ACTIVE),
  };
  if (src.width != null) meta.width = Number(src.width) || 0;
  if (src.height != null) meta.height = Number(src.height) || 0;
  if (ocrRaw) meta.ocr_text = ocrRaw.slice(0, ATTACH_OCR_MAX);
  if (truncated) meta.truncated = true;
  return meta;
}

/** 计数/展示只看 active */
export function activeAttachments(list) {
  const arr = Array.isArray(list) ? list : [];
  return arr.filter(
    (a) => a && String(a.status || ATTACH_STATUS_ACTIVE) === ATTACH_STATUS_ACTIVE
  );
}

/** 判断某个 stash 是否 ephemeral（防晋升用） */
export function isEphemeralStash(rec) {
  return !!(rec && rec.ephemeral === true);
}

/** 附件 OCR/配文摘要（写 question / 微信通知用） */
export function attachmentCaptionSummary(list) {
  const arr = activeAttachments(list);
  const parts = [];
  for (const a of arr) {
    const cap = String((a && a.caption) || "").trim();
    if (cap) parts.push(cap);
  }
  return parts.join(" ").slice(0, ATTACH_CAPTION_MAX);
}

/**
 * QA 终态对象键（Q3 幂等）：agent/qa/{qa_id}/{side}/{sort_order}_{attachment_id}.{ext}
 * 同一来源 → 同一目标，重复复制不产生新对象。
 */
export function finalQaR2Key(qaId, side, attachment, ext) {
  const n = Number((attachment && attachment.sort_order) || 1) || 1;
  const aid = String((attachment && attachment.attachment_id) || "");
  const e = String(ext || "bin").replace(/[^\w]/g, "") || "bin";
  return `agent/qa/${String(qaId || "")}/${String(side || ATTACH_SIDE_Q)}/${n}_${aid}.${e}`;
}

/** 删除 R2 对象（清扫 / staging 清理用） */
export async function deleteR2Object(r2, key) {
  if (!r2 || !key) return false;
  try {
    await r2.delete(String(key));
    return true;
  } catch (e) {
    return false;
  }
}

/** 删除 KV stash（清扫 / staging 清理用） */
export async function deleteAttachmentStash(kv, key) {
  if (!kv || !key) return false;
  try {
    await kv.delete(String(key));
    return true;
  } catch (e) {
    return false;
  }
}

/** 复制对象并做终态校验（head → get 兜底） */
async function copyR2Object(r2, src, dest, mime) {
  const obj = await r2.get(src);
  if (!obj) throw new Error(`附件源对象不存在：${src}`);
  const buf = await obj.arrayBuffer();
  await r2.put(dest, buf, {
    httpMetadata: { contentType: String(mime || "application/octet-stream") },
  });
  let exists = false;
  try {
    const head = await r2.head(dest);
    exists = !!head;
  } catch (e) {
    exists = false;
  }
  if (!exists) {
    try {
      const check = await r2.get(dest);
      exists = !!check;
    } catch (e) {
      exists = false;
    }
  }
  if (!exists) throw new Error(`附件复制校验失败：${dest}`);
  return buf;
}

/**
 * staging → QA 终态复制（N2）：agent/qa/_stage/{qa_id}/… → agent/qa/{qa_id}/{side}/…
 * 全部成功才允许 insert QA；失败抛错（调用方拒绝写入）。
 * @returns {Promise<object[]>} 终态附件元数据（r2_key 已改写为 final key）
 */
export async function copyStagingAttachmentsToFinal(r2, attachments, qaId, side) {
  const out = [];
  const list = Array.isArray(attachments) ? attachments : [];
  if (!r2 || !list.length) return out;
  const s = String(side || ATTACH_SIDE_Q);
  for (const a of list) {
    const src = String((a && a.r2_key) || "").trim();
    if (!src) continue;
    const ext = (src.split(".").pop() || "bin").replace(/[^\w]/g, "") || "bin";
    if (src.indexOf("agent/qa/_stage/") === 0) {
      const dest = finalQaR2Key(qaId, s, a, ext);
      await copyR2Object(r2, src, dest, (a && a.mime) || "");
      out.push(Object.assign({}, a, { r2_key: dest }));
    } else {
      // 已是终态 key：原样沿用（不重复复制）
      out.push(Object.assign({}, a));
    }
  }
  return out;
}

/**
 * QA 侧附件引用解析（persisted 流；函数侧共用）。
 * 规则（M2 + P1 + R8-MF2 防晋升）：
 * - 只接受 qa scope；chat scope 引用 → ATTACH_SCOPE_MISMATCH（400）
 * - staging 维度（side=q，QA 行尚未存在）与 qa 维度（side=q）均可命中
 * - stash.ephemeral=true → ATTACH_EPHEMERAL_REJECTED（400，绝不晋升）
 * - stash 缺失 → ATTACH_STASH_MISSING（400）
 * - owner 与会话 phone 不一致 → PHONE_SESSION_MISMATCH（403）
 * @returns {Promise<{ok:boolean, attachments?:object[], code?:string, status?:number, reason?:string, attachment_id?:string, hint?:string}>}
 */
export async function resolveQaAttachmentRefs(kv, body, opts) {
  const o = opts || {};
  const owner = String(o.owner || "");
  const qaId = String(o.qa_id || (body && body.qa_id) || "");
  const list = Array.isArray(body && body.attachments) ? body.attachments : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const aid = String(item.attachment_id || "");
    if (!aid) continue;
    const scope = String(item.scope || ATTACH_SCOPE_QA);
    if (scope !== ATTACH_SCOPE_QA) {
      return {
        ok: false,
        code: REASON_ATTACH_SCOPE_MISMATCH,
        status: 400,
        reason: "scope_not_qa",
        attachment_id: aid,
        hint: "QA 行只接受 qa scope 附件",
      };
    }
    let rec = null;
    if (qaId) {
      rec = await getAttachmentStash(kv, stageStashKey(qaId, aid));
      if (!rec) rec = await getAttachmentStash(kv, qaStashKey(qaId, ATTACH_SIDE_Q, aid));
    }
    if (!rec) {
      // 防晋升兜底：chat 维度命中 → ephemeral 报 ATTACH_EPHEMERAL_REJECTED，否则 scope 不匹配
      const msgId = String(item.message_id || (body && body.message_id) || "");
      if (msgId) {
        const chatRec = await getAttachmentStash(kv, chatStashKey(msgId, aid));
        if (chatRec) {
          if (chatRec.ephemeral === true) {
            return {
              ok: false,
              code: REASON_ATTACH_EPHEMERAL_REJECTED,
              status: 400,
              reason: "ephemeral",
              attachment_id: aid,
              hint: "该附件为临时附件，请重新上传后再试",
            };
          }
          return {
            ok: false,
            code: REASON_ATTACH_SCOPE_MISMATCH,
            status: 400,
            reason: "scope_not_qa",
            attachment_id: aid,
            hint: "QA 行只接受 qa scope 附件",
          };
        }
      }
      return {
        ok: false,
        code: REASON_ATTACH_STASH_MISSING,
        status: 400,
        reason: "stash_missing",
        attachment_id: aid,
        hint: "附件已失效，请重新上传",
      };
    }
    if (rec.ephemeral === true) {
      return {
        ok: false,
        code: REASON_ATTACH_EPHEMERAL_REJECTED,
        status: 400,
        reason: "ephemeral",
        attachment_id: aid,
        hint: "该附件为临时附件，请重新上传后再试",
      };
    }
    if (owner && String(rec.owner || "") && String(rec.owner) !== owner) {
      return {
        ok: false,
        code: "PHONE_SESSION_MISMATCH",
        status: 403,
        reason: "owner_mismatch",
        attachment_id: aid,
      };
    }
    out.push(rec);
  }
  return { ok: true, attachments: out };
}

/**
 * QA 附件复制到 gold 前缀（Q3 幂等 key；流式 get→put；复制后校验对象存在）。
 * 只复制终态 key（agent/qa/{qa_id}/…），_stage 中间件不复制。
 * @returns {Promise<object[]>} 复制后的附件元数据（r2_key 已改写）
 */
export async function copyAttachmentsToGold(r2, attachments, goldId) {
  const out = [];
  const list = Array.isArray(attachments) ? attachments : [];
  if (!r2 || !list.length) return out;
  let n = 0;
  for (const a of list) {
    const src = String((a && a.r2_key) || "").trim();
    if (!src) continue;
    if (src.indexOf("agent/qa/") !== 0) continue;
    if (src.indexOf("_stage") >= 0) continue;
    n += 1;
    const ext = (src.split(".").pop() || "bin").replace(/[^\w]/g, "") || "bin";
    const aid = String((a && a.attachment_id) || "");
    const dest = `agent/gold/${String(goldId || "")}/${n}_${aid}.${ext}`;
    await copyR2Object(r2, src, dest, (a && a.mime) || "");
    out.push(Object.assign({}, a, { r2_key: dest, sort_order: n }));
  }
  return out;
}
