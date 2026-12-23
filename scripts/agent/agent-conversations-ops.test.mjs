import {
  isConvOpsAdmin,
  maskPhone,
  resolveOpsListAll,
  resolveListQuery,
  canAccessConversation,
  conversationForOpsList,
} from "../../functions/api/agent-conversations.js";

function assert(c, m) {
  if (!c) throw new Error(m || "assert");
}

assert(isConvOpsAdmin(0x01) === true);
assert(isConvOpsAdmin(0x02) === true);
assert(isConvOpsAdmin(0x03) === true);
assert(isConvOpsAdmin(0x04) === false);

assert(resolveOpsListAll(0x02, "1") === true);
assert(resolveOpsListAll(0x08, "1") === false, "content reviewer all=1 ignored");

const sp = new URLSearchParams("all=1&include_deleted=1&user_phone=13800138000");
const qDbg = resolveListQuery(0x02, sp);
assert(qDbg.listAll === true);
assert(qDbg.includeDeleted === true);
assert(qDbg.filterPhone === "13800138000");

const qCnt = resolveListQuery(0x08, sp);
assert(qCnt.listAll === false);
assert(qCnt.includeDeleted === false);

assert(canAccessConversation("111", "111", 0x08) === true);
assert(canAccessConversation("111", "222", 0x08) === false);
assert(canAccessConversation("111", "222", 0x02) === true);

const listed = conversationForOpsList({
  id: "abc",
  user_phone: "13800138000",
  session_id: "secret-session",
  title: "hi",
  message_count: 3,
  status: "deleted",
});
assert(listed.masked_phone === "138****8000");
assert(listed.session_id === undefined);
assert(!("user_phone" in listed));

assert(maskPhone("12") === "***");

console.log("agent-conversations-ops.test.mjs OK");