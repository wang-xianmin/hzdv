/**
 * 宿主项目适配层（hzdv）
 *
 * 移植到另一项目时：改本文件，指向该项目的 KV / 运维鉴权实现即可。
 * agent 业务代码不要直接 import 宿主路径。
 */

export {
  pickKvBinding,
  kvBindingHint,
} from "../../../functions/lib/kv-binding.js";

export {
  pickD1Binding,
  pickR2Binding,
} from "../../../functions/lib/cloudflare-bindings.js";

export {
  requireAgentSession,
  resolvePersistGate,
  agentSessionErrorResponse,
} from "../../../functions/lib/agent-session.js";

export {
  ensureAgentChatTables,
  ensureConversation,
  insertChatMessage,
  getMessage,
  buildConversationTitle,
  getConversationOwner,
} from "../../../functions/lib/agent-chat-store.js";

export {
  getAttachmentStash,
  chatStashKey,
  qaStashKey,
  chatStashPrefix,
  qaStashPrefix,
  stageStashPrefix,
  countAttachmentStash,
  buildAttachmentMeta,
  ATTACH_MAX_PER_MESSAGE,
  ATTACH_SCOPE_CHAT,
  ATTACH_SCOPE_QA,
  REASON_ATTACH_EPHEMERAL_REJECTED,
} from "../../../functions/lib/agent-attachments.js";

export {
  assertOpsAccess,
  assertHeroOpsAccess,
  assertAnyLoginAccess,
  opsAuthErrorResponse,
} from "../../../functions/lib/ops-auth.js";

export {
  assertTranslatorAccess,
  translatorAuthErrorResponse,
} from "../../../functions/lib/translator-auth.js";

export {
  COMPANY_REF_HINT_ZH,
  COMPANY_PROMPT_ZH,
  COMPANY_PROMPT_EN,
} from "../../../functions/lib/company-profile.js";

export {
  scheduleChatAutoQaTransfer,
  runChatAutoQaTransfer,
} from "../../../functions/lib/chat-auto-qa.js";

export {
  getChatScopeMatch,
  normalizeChatScopeText,
  normalizeChatScopeHistory,
} from "../../../functions/lib/chat-scope-topics.js";
