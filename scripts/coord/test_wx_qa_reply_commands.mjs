import assert from "node:assert/strict";
import {
  parseFetchFullTextCommand,
  parseQaReply,
  parseQaReplyTrailingCode,
  isMisclassifiedFetchAsRevise,
  parseDevTeamQaCommand,
  parseQaNewReplyReviseCommand,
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

assert.deepEqual(parseFetchFullTextCommand("67原文"), { code: 67 });

assert.equal(parseFetchFullTextCommand("45 价格改为 199"), null);

assert.equal(parseDevTeamQaCommand("45 新答案"), null);
assert.equal(parseQaReplyTrailingCode("新答案 45"), null);

assert.equal(parseDevTeamQaCommand("45 价格改为 199").code, 45);
assert.equal(parseDevTeamQaCommand("45 价格改为 199").answer, "价格改为 199");

assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45：全文")), true);
assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45：全文。")), true);
assert.equal(isMisclassifiedFetchAsRevise(parseQaReply("45 新答案")), false);

assert.equal(parseQaReplyTrailingCode("答案正文45"), null);

const expected67 = { code: 67, answer: "价格改为199" };
assert.deepEqual(parseDevTeamQaCommand("67新回复：价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67新回答：价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67新答复：价格改为199"), expected67);
assert.deepEqual(parseQaNewReplyReviseCommand("67新回复：价格改为199"), expected67);
assert.deepEqual(parseQaNewReplyReviseCommand("67新回答：价格改为199"), expected67);
assert.deepEqual(parseQaNewReplyReviseCommand("67新答复：价格改为199"), expected67);

assert.equal(parseDevTeamQaCommand("67新回复："), null);
assert.equal(parseDevTeamQaCommand("67新回答："), null);
assert.equal(parseDevTeamQaCommand("67新答复："), null);
assert.equal(parseDevTeamQaCommand("67 新答复："), null);

assert.deepEqual(parseDevTeamQaCommand("67 新回复：价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67新回复:价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67 新回答：价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67新回答:价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67 新答复：价格改为199"), expected67);
assert.deepEqual(parseDevTeamQaCommand("67新答复:价格改为199"), expected67);

assert.deepEqual(parseDevTeamQaCommand("新回复：价格改为199 67"), expected67);
assert.deepEqual(parseDevTeamQaCommand("新回答：价格改为199 67"), expected67);
assert.deepEqual(parseDevTeamQaCommand("新答复：价格改为199 67"), expected67);

assert.equal(parseDevTeamQaCommand("67新答复价格改为199"), null);
assert.equal(parseDevTeamQaCommand("67新回复价格改为199"), null);
assert.equal(parseDevTeamQaCommand("67新回答价格改为199"), null);

console.log("test_wx_qa_reply_commands.mjs OK");
