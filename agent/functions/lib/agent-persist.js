/**
 * 企业 Agent 会话持久化（agent 侧适配层）。
 *
 * 依据草案 R8 §8：
 * - persist 分支前置 resolveSessionPhone → loadOpsUser 全链；无会话 → persist=skipped reason=no_session_phone（对话继续）。
 * - persistEnabled=false（ephemeral）：仅 chat-scope 上传有效，vision 从 chat-scope 对象读临时 base64 送模，**永不写 D1**。
 * - persisted 流：组校验 → ensure conversation（gate_json 快照 + 服务端标题）→ 附件解析 → 写 user 消息行 → 回复 → assistant 行。
 * - 任一附件解析失败 → 整笔拒绝（M2）：ephemeral stash → ATTACH_EPHEMERAL_REJECTED；stash 缺失 → ATTACH_STASH_MISSING。
 *
 * 依赖宿主能力统一从 ../lib/host.js 引入（移植只改 host.js）。
 */

import {
  pickD1Binding,
  pickR2Binding,
  pickKvBinding,
  requireAgentSession,
  resolvePersistGate,
  ensureAgentChatTables,
  ensureConversation,
  insertChatMessage,
  getMessage,
  buildConversationTitle,
  getConversationOwner,
  getAttachmentStash,
  chatStashKey,
  qaStashKey,
  chatStashPrefix,
  qaStashPrefix,
  stageStashPrefix,
  countAttachmentStash,
  buildAttachmentMeta,
  getChatScopeMatch,
  normalizeChatScopeHistory,
  ATTACH_MAX_PER_MESSAGE,
  ATTACH_SCOPE_CHAT,
  ATTACH_SCOPE_QA,
  REASON_ATTACH_EPHEMERAL_REJECTED,
} from "./host.js";

export const PERSIST_REASON_NO_SESSION = "no_session_phone";
export const PERSIST_REASON_USER_NOT_FOUND = "user_not_found";
export const PERSIST_REASON_DISABLED = "account_disabled";
export const PERSIST_REASON_MISMATCH = "phone_session_mismatch";
export const PERSIST_REASON_NOT_GATE = "not_gate";
export const PERSIST_REASON_RECORDING_OFF = "recording_disabled";
export const PERSIST_REASON_STASH_MISSING = "attachment_stash_missing";
export const PERSIST_REASON_EPHEMERAL = REASON_ATTACH_EPHEMERAL_REJECTED;

/** 附件 stash 缺失错误码（草案未固定，取语义化自有码） */
export const REASON_ATTACH_STASH_MISSING = "ATTACH_STASH_MISSING";
/** scope 不匹配（非 ephemeral 流引用了持久对象 / ephemeral 流引用了不允许的对象） */
export const REASON_ATTACH_SCOPE_MISMATCH = "ATTACH_SCOPE_MISMATCH";

function bytesToBase64(bytes) {
  const chunk = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function planError(status, code, message, hint) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  if (hint) err.hint = hint;
  return err;
}

/** FIX12：缺省 attachments 时不得得到 undefined（原 Array.isArray 三元误判） */
function attachmentListFromBody(body) {
  const raw = body && body.attachments;
  return Array.isArray(raw) ? raw : [];
}

/**
 * 解析本轮附件（M2 三来源：chat-scope / qa-scope；ephemeral 只允许 chat-scope）。
 *
 * 规则：
 * - persisted 流：stash.ephemeral=true → ATTACH_EPHEMERAL_REJECTED（防晋升，400）；stash 缺失 → ATTACH_STASH_MISSING（400）；
 *   owner 必须等于会话 phone（否则 403）。
 * - ephemeral 流：不写 D1 → 无晋升风险；仅接受 chat-scope；stash 缺失只跳过该附件（对话继续）；
 *   owner 仍须等于会话 phone。
 * - allowQa=false 时（llm-chat）：qa-scope 项直接跳过——P1「qa-scope stash 不进 chat 消息行」。
 *
 * @returns {Promise<{ok:boolean, reason?:string, code?:string, status?:number, metas?:object[], skipped?:object[]}>}
 */
export async function resolveAttachmentMetas(env, body, opts) {
  const list = attachmentListFromBody(body);
  const kv = pickKvBinding(env);
  const persisted = !!(opts && opts.persisted);
  const owner = String((opts && opts.owner) || "");
  const allowQa = !(opts && opts.allowQa === false);
  const metas = [];
  const skipped = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const aid = String(item.attachment_id || "");
    if (!aid) continue;
    const scope = String(item.scope || ATTACH_SCOPE_CHAT);
    const side = String(item.side || "q");
    if (scope === ATTACH_SCOPE_QA && !allowQa) {
      skipped.push({ attachment_id: aid, reason: "qa_scope_not_in_chat_message" });
      continue;
    }
    // ephemeral 流只认 chat-scope（qa-scope 已在上传层被拒，无 stash）——先于 stash 查找判定
    if (!persisted && scope !== ATTACH_SCOPE_CHAT) {
      return {
        ok: false,
        reason: REASON_ATTACH_SCOPE_MISMATCH,
        code: REASON_ATTACH_SCOPE_MISMATCH,
        status: 400,
        attachment_id: aid,
        hint: "非录制门槛账号仅支持 chat scope 附件",
      };
    }
    let rec = null;
    if (scope === ATTACH_SCOPE_QA) {
      const qaId = String(item.qa_id || (body && body.qa_id) || "");
      if (!qaId) {
        return {
          ok: false,
          reason: PERSIST_REASON_STASH_MISSING,
          code: REASON_ATTACH_STASH_MISSING,
          status: 400,
          attachment_id: aid,
        };
      }
      rec = await getAttachmentStash(kv, qaStashKey(qaId, side, aid));
    } else {
      const msgId = String(item.message_id || (body && body.message_id) || "");
      if (!msgId) {
        return {
          ok: false,
          reason: PERSIST_REASON_STASH_MISSING,
          code: REASON_ATTACH_STASH_MISSING,
          status: 400,
          attachment_id: aid,
        };
      }
      rec = await getAttachmentStash(kv, chatStashKey(msgId, aid));
    }
    if (!rec) {
      if (!persisted) {
        // ephemeral：无晋升风险，缺失只跳过（对话继续）
        skipped.push({ attachment_id: aid, reason: PERSIST_REASON_STASH_MISSING });
        continue;
      }
      return {
        ok: false,
        reason: PERSIST_REASON_STASH_MISSING,
        code: REASON_ATTACH_STASH_MISSING,
        status: 400,
        attachment_id: aid,
      };
    }
    // owner 恒为会话 phone（不信请求体）
    if (owner && String(rec.owner || "") && String(rec.owner) !== owner) {
      return {
        ok: false,
        reason: PERSIST_REASON_MISMATCH,
        code: "PHONE_SESSION_MISMATCH",
        status: 403,
        attachment_id: aid,
      };
    }
    // 防晋升兜底（R8-MF2 / S5.2）：persisted 流不得引用 ephemeral 对象
    if (persisted && rec.ephemeral === true) {
      return {
        ok: false,
        reason: PERSIST_REASON_EPHEMERAL,
        code: REASON_ATTACH_EPHEMERAL_REJECTED,
        status: 400,
        attachment_id: aid,
        hint: "该附件为临时附件，请重新上传后再试",
      };
    }
    metas.push(rec);
  }

  if (metas.length > ATTACH_MAX_PER_MESSAGE) {
    return {
      ok: false,
      reason: "attach_limit_exceeded",
      code: "ATTACH_LIMIT_EXCEEDED",
      status: 400,
      hint: `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`,
    };
  }

  const dimCounts = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const aid = String(item.attachment_id || "");
    if (!aid) continue;
    const scope = String(item.scope || ATTACH_SCOPE_CHAT);
    const side = String(item.side || "q");
    let dimKey = "";
    if (scope === ATTACH_SCOPE_QA) {
      const qaId = String(item.qa_id || (body && body.qa_id) || "");
      if (!qaId) continue;
      dimKey = `qa:${qaId}:${side}`;
    } else {
      const msgId = String(item.message_id || (body && body.message_id) || "");
      if (!msgId) continue;
      dimKey = `msg:${msgId}`;
    }
    dimCounts.set(dimKey, (dimCounts.get(dimKey) || 0) + 1);
    if (dimCounts.get(dimKey) > ATTACH_MAX_PER_MESSAGE) {
      return {
        ok: false,
        reason: "attach_limit_exceeded",
        code: "ATTACH_LIMIT_EXCEEDED",
        status: 400,
        hint: `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`,
      };
    }
  }

  if (kv) {
    for (const dimKey of dimCounts.keys()) {
      let prefix = "";
      if (dimKey.startsWith("msg:")) {
        prefix = chatStashPrefix(dimKey.slice(4));
      } else if (dimKey.startsWith("qa:")) {
        const parts = dimKey.slice(3).split(":");
        prefix = qaStashPrefix(parts[0], parts[1] || "q");
      }
      if (!prefix) continue;
      const used = await countAttachmentStash(kv, prefix);
      if (used > ATTACH_MAX_PER_MESSAGE) {
        return {
          ok: false,
          reason: "attach_limit_exceeded",
          code: "ATTACH_LIMIT_EXCEEDED",
          status: 400,
          hint: `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`,
        };
      }
    }
  }

  return { ok: true, metas, skipped };
}

/** 从 R2 读附件字节 → vision base64（≤2.5MB/页，cap 6） */
export async function loadAttachmentVision(env, metas, opts) {
  const r2 = pickR2Binding(env);
  const out = [];
  if (!r2 || !Array.isArray(metas) || !metas.length) return out;
  const cap = Number((opts && opts.cap) || 6);
  let page = 0;
  for (const rec of metas) {
    if (out.length >= cap) break;
    const mime = String((rec && rec.mime) || "");
    if (mime.indexOf("image/") !== 0) continue;
    const key = String((rec && rec.r2_key) || "");
    if (!key) continue;
    try {
      const obj = await r2.get(key);
      if (!obj) continue;
      const buf = await obj.arrayBuffer();
      const b64 = bytesToBase64(new Uint8Array(buf));
      page += 1;
      out.push({
        page,
        mime,
        base64: b64.slice(0, 2500000),
        caption: String((rec && rec.caption) || "").slice(0, 500),
      });
    } catch (e) {
      /* 单个附件读失败不阻断其它附件 */
    }
  }
  return out;
}

/** recording_disabled（总开关关）时跳过话题匹配：不调用语义/模型、零额外延迟，仍保留防覆盖语义 */
export function shouldQueryChatScopeMatch(gate) {
  return !(gate && gate.reason === "recording_disabled");
}

/**
 * 聊天范围话题门（纯逻辑）：在既有录制门禁结果上叠加话题命中。
 * 1) 已有 gate 或话题命中且总开关未关 → enabled，快照带 scope:'topic' 等字段；
 * 2) recording_disabled（总开关关）绝不被话题覆盖；
 * 3) 未命中且非 gate → 保持原 disabled/reason。不修改入参。
 */
export function applyChatScopeGate(gateResult, scopeMatch) {
  const gr = gateResult || {};
  const gateSnap = { ...(gr.gate || {}) };
  if (gr.reason === "recording_disabled") {
    return { enabled: false, reason: "recording_disabled", gate: gateSnap };
  }
  if (scopeMatch && scopeMatch.matched) {
    gateSnap.enabled = true;
    gateSnap.scope = "topic";
    gateSnap.scope_topic_id = String(scopeMatch.topic_id || "");
    gateSnap.scope_topic = String(scopeMatch.topic || "");
    gateSnap.scope_match_via = String(scopeMatch.via || "topic");
    if (scopeMatch.keyword) gateSnap.scope_keyword = String(scopeMatch.keyword);
    if (scopeMatch.score != null) gateSnap.scope_score = Number(scopeMatch.score);
    if (scopeMatch.via === "model") {
      if (scopeMatch.model) gateSnap.scope_judge_model = String(scopeMatch.model);
      if (scopeMatch.reason) {
        gateSnap.scope_judge_reason = String(scopeMatch.reason)
          .replace(/[\u0000-\u001f\u007f]/g, " ")
          .trim()
          .slice(0, 80);
      }
    }
    return { enabled: true, reason: "", gate: gateSnap };
  }
  return { enabled: !!gr.enabled, reason: String(gr.reason || ""), gate: gateSnap };
}

/**
 * 生成本轮的持久化计划。
 * @returns {Promise<{enabled:boolean, reason:string, code:string, status:number, phone:string,
 *   conversation_id:string, message_id:string, session_id:string, gate:object, attachments:object[],
 *   error:boolean}>}
 */
export async function resolveChatPersistPlan(env, request, body, opts) {
  const opts_allowQa = !(opts && opts.allowQa === false);
  const plan = {
    enabled: false,
    reason: "",
    code: "",
    status: 0,
    error: false,
    phone: "",
    conversation_id: "",
    message_id: "",
    session_id: "",
    gate: {},
    attachments: [],
    ephemeral: true,
    history: [],
  };

  if (!request) {
    plan.reason = PERSIST_REASON_NO_SESSION;
    plan.code = "NO_SESSION_PHONE";
    return plan;
  }

  let session = null;
  try {
    session = await requireAgentSession(env, request, body || {});
  } catch (err) {
    const code = String((err && err.code) || "");
    if (code === "PHONE_SESSION_MISMATCH") {
      plan.reason = PERSIST_REASON_MISMATCH;
      plan.code = code;
      plan.status = Number(err && err.status) || 403;
      plan.error = true;
      return plan;
    }
    if (code === "USER_NOT_FOUND") {
      plan.reason = PERSIST_REASON_USER_NOT_FOUND;
      plan.code = code;
      return plan;
    }
    if (code === "ACCOUNT_DISABLED") {
      plan.reason = PERSIST_REASON_DISABLED;
      plan.code = code;
      return plan;
    }
    plan.reason = PERSIST_REASON_NO_SESSION;
    plan.code = code || "NO_SESSION_PHONE";
    return plan;
  }
  plan.phone = session.phone;
  plan.session_id = session.sid || "";

  const d1 = pickD1Binding(env);
  let gate = null;
  try {
    gate = await resolvePersistGate(env, d1, session.user);
  } catch (e) {
    gate = { enabled: false, gate: {}, reason: PERSIST_REASON_NOT_GATE };
  }
  // 聊天范围话题：已登录用户命中已勾选话题时允许落库（总开关关不可覆盖，见 applyChatScopeGate）；
  // 匹配查询异常 fail-open 为未命中，不阻断对话与原有门禁语义。
  plan.history = normalizeChatScopeHistory(
    body ? body.history || body.messages || body.chatHistory : undefined
  );
  let scopeMatch = { matched: false };
  if (shouldQueryChatScopeMatch(gate)) {
    try {
      scopeMatch = await getChatScopeMatch(env, d1, String((body && (body.message || body.prompt)) || ""), {
        history: plan.history,
      });
    } catch (e) {
      scopeMatch = { matched: false };
    }
  }
  const appliedGate = applyChatScopeGate(gate, scopeMatch);
  gate = {
    ...gate,
    enabled: appliedGate.enabled,
    reason: appliedGate.reason,
    gate: appliedGate.gate,
  };
  plan.gate = gate.gate || {};
  plan.ephemeral = !gate.enabled;
  if (!gate.enabled) {
    plan.reason = String(gate.reason || PERSIST_REASON_NOT_GATE);
  }

  const resolved = await resolveAttachmentMetas(env, body || {}, {
    persisted: gate.enabled,
    owner: session.phone,
    allowQa: opts_allowQa,
  });
  if (!resolved.ok) {
    return Object.assign({}, plan, {
      error: true,
      reason: resolved.reason,
      code: resolved.code || resolved.reason,
      status: resolved.status || 400,
      attachment_id: resolved.attachment_id || "",
      hint: resolved.hint || "",
      attachments: [],
    });
  }
  plan.attachments = resolved.metas || [];

  const list = attachmentListFromBody(body);
  const first = list.find((x) => x && typeof x === "object") || {};
  plan.conversation_id = String((body && body.conversation_id) || first.conversation_id || "");
  plan.message_id = String((body && body.message_id) || first.message_id || "");
  if (!plan.message_id) {
    plan.message_id =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID().replace(/-/g, "")
        : "ms" + String(Date.now()) + Math.random().toString(16).slice(2, 10);
  }

  // 组校验（N1）前置：会话已存在且归属他人 → 403（零副作用，不写任何行）
  if (gate.enabled && plan.conversation_id && d1) {
    const owner = await getConversationOwner(d1, plan.conversation_id).catch(() => null);
    if (owner && owner !== plan.phone) {
      return Object.assign({}, plan, {
        error: true,
        reason: PERSIST_REASON_MISMATCH,
        code: "PHONE_SESSION_MISMATCH",
        status: 403,
        hint: "会话归属校验失败",
        attachments: [],
      });
    }
  }

  plan.enabled = gate.enabled;
  return plan;
}

/** 组校验 + ensure conversation（gate_json 快照 + 服务端标题） */
export async function beginChatTurn(env, plan, payload) {
  if (!plan || !plan.enabled) throw new Error("persist disabled");
  const d1 = pickD1Binding(env);
  if (!d1) throw new Error("D1 not configured");
  await ensureAgentChatTables(d1);

  const userText = String((payload && payload.user_text) || "");
  const attachMetas = plan.attachments || [];
  if (attachMetas.length > ATTACH_MAX_PER_MESSAGE) {
    throw planError(
      400,
      "ATTACH_LIMIT_EXCEEDED",
      `单条消息最多 ${ATTACH_MAX_PER_MESSAGE} 个附件`
    );
  }
  const mid = String(plan.message_id || "");
  if (mid) {
    const existing = await getMessage(d1, mid);
    if (existing) {
      const owner = String(existing.user_phone || "");
      const phone = String(plan.phone || "");
      if (String(existing.role || "") !== "user") {
        throw planError(400, "MESSAGE_ROLE_MISMATCH", "message_id 已存在且非 user 行");
      }
      if (owner && phone && owner !== phone) {
        throw planError(
          403,
          "MESSAGE_OWNER_MISMATCH",
          "message_id 归属他人",
          "禁止写入他人会话"
        );
      }
      if (existing.conversation_id) {
        plan.conversation_id = String(existing.conversation_id);
      }
    }
  }
  const conv = await ensureConversation(d1, {
    id: plan.conversation_id || "",
    user_phone: plan.phone,
    session_id: plan.session_id || "",
    gate: plan.gate || {},
    title: buildConversationTitle(userText),
  });

  const userMsg = await insertChatMessage(d1, {
    id: plan.message_id,
    conversation_id: conv.id,
    user_phone: plan.phone,
    role: "user",
    content_text: userText,
    attachments: attachMetas.map((a) => buildAttachmentMeta(a)),
    model_badge: "",
  });

  return {
    conversation_id: conv.id,
    message_id: userMsg ? userMsg.id : plan.message_id,
  };
}

/** 写 assistant 行（v1 附件空，P7） */
export async function finishChatTurn(env, plan, payload) {
  if (!plan || !plan.enabled) throw new Error("persist disabled");
  const d1 = pickD1Binding(env);
  if (!d1) throw new Error("D1 not configured");
  const convId = String((payload && payload.conversation_id) || plan.conversation_id || "");
  if (!convId) throw new Error("缺少 conversation_id");
  const asst = await insertChatMessage(d1, {
    conversation_id: convId,
    user_phone: plan.phone,
    role: "assistant",
    content_text: String((payload && payload.reply) || ""),
    attachments: [],
    model_badge: String((payload && payload.model_badge) || ""),
  });
  return {
    conversation_id: convId,
    assistant_message_id: asst ? asst.id : "",
  };
}

/**
 * 落库本轮对话（conversation + user 消息 + assistant 消息）——一次性版本。
 * @returns {Promise<{conversation_id:string, message_id:string, assistant_message_id:string}>}
 */
export async function persistChatTurn(env, plan, payload) {
  if (!plan || !plan.enabled) throw new Error("persist disabled");
  const head = await beginChatTurn(env, plan, payload);
  const tail = await finishChatTurn(env, plan, {
    reply: (payload && payload.reply) || "",
    model_badge: (payload && payload.model_badge) || "",
    conversation_id: head.conversation_id,
  });
  return {
    conversation_id: head.conversation_id,
    message_id: head.message_id,
    assistant_message_id: tail.assistant_message_id,
  };
}

/** 统一的 persist 结果字段（写进响应 / SSE done 事件） */
export function persistResult(plan, info, error) {
  if (error) {
    const code = String((error && error.code) || error) || "persist_failed";
    return { status: "skipped", reason: code, error: code };
  }
  if (!plan || !plan.enabled) {
    return {
      status: "skipped",
      reason: String((plan && plan.reason) || PERSIST_REASON_NOT_GATE),
    };
  }
  const out = {
    status: "stored",
    conversation_id: (info && info.conversation_id) || "",
    message_id: (info && info.message_id) || "",
    assistant_message_id: (info && info.assistant_message_id) || "",
  };
  if (!out.assistant_message_id) out.status = "partial";
  return out;
}

export { planError };
