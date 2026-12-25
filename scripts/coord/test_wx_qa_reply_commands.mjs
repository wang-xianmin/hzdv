import assert from "node:assert/strict";
import {
  parseFetchFullTextCommand,
  parseQaReply,
  parseQaReplyTrailingCode,
  isMisclassifiedFetchAsRevise,
  parseDevTeamQaCommand,
} from "../../functions/lib/wx-qa-reply.js";

const fetchCases = [
  "全文 45",
  "45 全文",
  "原文 45",
  "45 原文",
  "45全文",
  "全文45",
  "45原文",
  "原文45",
];
for (const s of fetchCases) {
  const f = parseFetchFullTextCommand(s);
  assert.ok(f && f.code === 45, "fetch fail: " + s);
}

assert.equal(parseFetchFullTextCommand("45 价格改为 199"), null);

assert.equal(parseQaReply("45 新答案").code, 45);
assert.equal(parseQaReply("45 新答案").answer, "新答案");
assert.equal(parseQaReplyTrailingCode("新答案 45").answer, "新答案");

assert.equal(parseQaReply("45 价格改为 199").answer, "价格改为 199");
assert.equal(parseDevTeamQaCommand("45 价格改为 199").code, 45);

assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45：全文")), true);
assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45：全文。")), true);
assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45 新答案")), false);

assert.equal(parseQaReplyTrailingCode("答案正文45"), null);

console.log("test_wx_qa_reply_commands.mjs OK");