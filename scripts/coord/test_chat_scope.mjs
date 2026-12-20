import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeChatScopeText,
  normalizeChatScopeKeywords,
  validateChatScopeTopic,
  getChatScopeMatch,
  listChatScopeTopics,
  saveChatScopeTopic,
  updateChatScopeTopic,
  setChatScopeTopicEnabled,
  deleteChatScopeTopic,
  encodeFloat32Base64,
  decodeFloat32Base64,
  cosineSimilarity,
  buildChatScopeEmbeddingText,
  resolveChatScopeSemanticThreshold,
  CHAT_SCOPE_SEMANTIC_THRESHOLD_DEFAULT,
  ensureChatScopeTopicEmbeddings,
} from "../../functions/lib/chat-scope-topics.js";
import { applyChatScopeGate } from "../../agent/functions/lib/agent-persist.js";
import { assertSuperuserAccess } from "../../functions/lib/ops-auth.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

// ---------- Fake D1（话题表） ----------
const byCreated = (a, b) =>
  a.created_at - b.created_at || String(a.id).localeCompare(String(b.id));
class FakeTopicD1 {
  constructor(rows) {
    this.rows = new Map((rows || []).map((r) => [r.id, { ...r }]));
    this.embeddingCol = false;
  }
  prepare(sql) {
    const self = this;
    return {
      args: [],
      bind(...a) {
        this.args = a;
        return this;
      },
      async run() {
        if (sql.includes("CREATE TABLE") || sql.includes("CREATE INDEX")) {
          return { success: true, meta: { changes: 0 } };
        }
        if (sql.startsWith("ALTER TABLE")) {
          self.embeddingCol = true;
          return { success: true, meta: { changes: 0 } };
        }
        if (sql.startsWith("UPDATE agent_chat_scope_topics SET embedding_b64")) {
          const [b64, id] = this.args;
          const r = self.rows.get(id);
          if (!r) return { success: true, meta: { changes: 0 } };
          r.embedding_b64 = b64;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("INSERT INTO agent_chat_scope_topics")) {
          const [id, topic, kw, enabled, created_by, created_at, updated_at] = this.args;
          self.rows.set(id, { id, topic, keywords_json: kw, enabled, created_by, created_at, updated_at });
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE agent_chat_scope_topics SET topic")) {
          const [topic, kw, enabled, updated_at, id] = this.args;
          const r = self.rows.get(id);
          if (!r) return { success: true, meta: { changes: 0 } };
          Object.assign(r, { topic, keywords_json: kw, enabled, updated_at });
          if (sql.includes("embedding_b64 = NULL")) r.embedding_b64 = null;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE agent_chat_scope_topics SET enabled")) {
          const [enabled, updated_at, id] = this.args;
          const r = self.rows.get(id);
          if (!r) return { success: true, meta: { changes: 0 } };
          r.enabled = enabled;
          r.updated_at = updated_at;
          return { success: true, meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM agent_chat_scope_topics")) {
          const ok = self.rows.delete(this.args[0]);
          return { success: true, meta: { changes: ok ? 1 : 0 } };
        }
        throw new Error("FakeTopicD1 unsupported run: " + sql.slice(0, 60));
      },
      async all() {
        if (sql.startsWith("PRAGMA")) {
          const names = [
            "id", "topic", "keywords_json", "enabled", "created_by", "created_at", "updated_at",
            ...(self.embeddingCol ? ["embedding_b64"] : []),
          ];
          return { results: names.map((name) => ({ name })) };
        }
        if (sql.includes("WHERE enabled = 1")) {
          return {
            results: [...self.rows.values()]
              .filter((r) => Number(r.enabled) !== 0)
              .sort(byCreated)
              .map((r) => ({ ...r })),
          };
        }
        if (sql.startsWith("SELECT")) {
          return { results: [...self.rows.values()].sort(byCreated).map((r) => ({ ...r })) };
        }
        throw new Error("FakeTopicD1 unsupported all: " + sql.slice(0, 60));
      },
      async first() {
        if (sql.includes("WHERE id = ?")) {
          const r = self.rows.get(this.args[0]);
          return r ? { ...r } : null;
        }
        throw new Error("FakeTopicD1 unsupported first: " + sql.slice(0, 60));
      },
    };
  }
}

function seededD1() {
  const row = (id, topic, keywords, enabled, created_at) => ({
    id,
    topic,
    keywords_json: JSON.stringify(keywords),
    enabled,
    created_by: "13900000000",
    created_at,
    updated_at: created_at,
  });
  return new FakeTopicD1([
    row("t1", "产品有哪些", ["qwen3.8-flash", "deepseek"], 1, 1),
    row("t2", "保修政策", [], 0, 2),
    row("t3", "售后服务", ["报修电话"], 1, 3),
    row("t4", "猫", ["x"], 1, 4),
  ]);
}

// ---------- 归一化与匹配 ----------
assert.equal(normalizeChatScopeText("你们的产品有哪些？"), "你们的产品有哪些");
assert.equal(
  normalizeChatScopeText("迪微有哪些产品吗"),
  normalizeChatScopeText("你们有哪些产品")
);
{
  const d1 = seededD1();
  // topic 包含命中
  let m = await getChatScopeMatch({}, d1, "请问你们的产品有哪些？");
  assert.equal(m.matched, true);
  assert.equal(m.topic_id, "t1");
  assert.equal(m.via, "topic");
  // topic 精确相等
  m = await getChatScopeMatch({}, d1, "产品有哪些");
  assert.equal(m.matched, true);
  assert.equal(m.topic_id, "t1");
  // keyword 命中
  m = await getChatScopeMatch({}, d1, "qwen3.8-flash 和 omni 区别");
  assert.equal(m.matched, true);
  assert.equal(m.via, "keyword");
  assert.equal(m.keyword, "qwen3.8-flash");
  // disabled 话题忽略
  m = await getChatScopeMatch({}, d1, "保修政策怎么弄");
  assert.equal(m.matched, false);
  // 公司称呼归一
  m = await getChatScopeMatch({}, d1, "迪微的产品有哪些吗");
  assert.equal(m.matched, true);
  assert.equal(m.topic_id, "t1");
  // 英文大小写/标点
  m = await getChatScopeMatch({}, d1, "What is QWEN3.8-FLASH?");
  assert.equal(m.matched, true);
  assert.equal(m.via, "keyword");
  // 确定性首个匹配：t1(keyword deepseek) 先于 t3(报修电话)
  m = await getChatScopeMatch({}, d1, "deepseek和报修电话哪个好");
  assert.equal(m.topic_id, "t1");
  assert.equal(m.keyword, "deepseek");
  // 单字 topic 仅精确相等命中、包含不命中；单字 keyword 不命中
  m = await getChatScopeMatch({}, d1, "猫很好");
  assert.equal(m.matched, false);
  m = await getChatScopeMatch({}, d1, "猫");
  assert.equal(m.matched, true);
  assert.equal(m.topic_id, "t4");
  // 空消息 / 无关消息
  assert.equal((await getChatScopeMatch({}, d1, "")).matched, false);
  assert.equal((await getChatScopeMatch({}, d1, "你好吗")).matched, false);
  // D1 不可用/查询异常 fail-open
  assert.equal((await getChatScopeMatch({}, null, "产品有哪些")).matched, false);
  const bad = await getChatScopeMatch(
    {},
    {
      prepare() {
        throw new Error("no such table");
      },
    },
    "产品有哪些"
  );
  assert.equal(bad.matched, false);
  assert.ok(bad.error);
}

// ---------- keywords/topic 校验纯函数 ----------
assert.deepEqual(normalizeChatScopeKeywords("a,b，c、d\ne"), ["a", "b", "c", "d", "e"]);
assert.deepEqual(normalizeChatScopeKeywords(["x", "x ", "y"]), ["x", "y"]);
assert.equal(validateChatScopeTopic("  话题  "), "话题");
assert.throws(() => validateChatScopeTopic(""), (e) => e.status === 400);
assert.throws(() => validateChatScopeTopic("长".repeat(501)), (e) => e.status === 400);
assert.throws(
  () => normalizeChatScopeKeywords(Array.from({ length: 21 }, (_, i) => "k" + i)),
  (e) => e.status === 400
);
assert.throws(
  () => normalizeChatScopeKeywords("k".repeat(101)),
  (e) => e.status === 400
);

// ---------- CRUD helper（fake D1） ----------
{
  const d1 = new FakeTopicD1();
  const saved = await saveChatScopeTopic(d1, {
    topic: "  测试话题  ",
    keywords: "a，b、a\nc",
    enabled: 1,
    created_by: "13900000000",
  });
  assert.equal(saved.topic, "测试话题");
  assert.deepEqual(saved.keywords, ["a", "b", "c"]);
  assert.equal(saved.enabled, true);
  assert.equal(saved.id.length, 32);

  const list = await listChatScopeTopics(d1);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, saved.id);

  const updated = await updateChatScopeTopic(d1, saved.id, {
    topic: "新话题",
    keywords: ["x", "y"],
    enabled: 0,
  });
  assert.equal(updated.topic, "新话题");
  assert.deepEqual(updated.keywords, ["x", "y"]);
  assert.equal(updated.enabled, false);

  const toggled = await setChatScopeTopicEnabled(d1, saved.id, 1);
  assert.equal(toggled.enabled, true);

  assert.equal(await updateChatScopeTopic(d1, "missing-id", { topic: "x" }), null);
  assert.equal(await setChatScopeTopicEnabled(d1, "missing-id", 1), null);

  assert.equal(await deleteChatScopeTopic(d1, saved.id), true);
  assert.equal((await listChatScopeTopics(d1)).length, 0);
  assert.equal(await deleteChatScopeTopic(d1, saved.id), false);
}

// ---------- applyChatScopeGate 四场景 ----------
{
  const matchTopic = { matched: true, topic_id: "t1", topic: "产品有哪些", via: "topic" };
  const matchKw = {
    matched: true,
    topic_id: "t1",
    topic: "产品有哪些",
    via: "keyword",
    keyword: "deepseek",
  };
  // 1) 非 gate + 命中 + 总开关开 → enabled，scope topic
  const g1 = { enabled: false, reason: "not_gate", gate: { enabled: false, typeMask: 0 } };
  const r1 = applyChatScopeGate(g1, matchTopic);
  assert.equal(r1.enabled, true);
  assert.equal(r1.reason, "");
  assert.equal(r1.gate.scope, "topic");
  assert.equal(r1.gate.scope_topic_id, "t1");
  assert.equal(r1.gate.scope_topic, "产品有哪些");
  assert.equal(r1.gate.scope_match_via, "topic");
  assert.equal(g1.gate.scope, undefined, "入参 gate 快照不被修改");

  // 2) recording_disabled + 命中 → 仍 disabled
  const r2 = applyChatScopeGate(
    { enabled: false, reason: "recording_disabled", gate: { enabled: false } },
    matchTopic
  );
  assert.equal(r2.enabled, false);
  assert.equal(r2.reason, "recording_disabled");
  assert.equal(r2.gate.scope, undefined);

  // 3) 正常 gate + 命中 → 保持 enabled 并加 scope（keyword）
  const baseGate = { enabled: true, typeMask: 64, uA_Tier: 5 };
  const r3 = applyChatScopeGate({ enabled: true, reason: "", gate: baseGate }, matchKw);
  assert.equal(r3.enabled, true);
  assert.equal(r3.gate.scope, "topic");
  assert.equal(r3.gate.scope_match_via, "keyword");
  assert.equal(r3.gate.scope_keyword, "deepseek");
  assert.equal(baseGate.scope, undefined, "入参不被修改");

  // 4) 未命中保持 disabled not_gate
  const r4 = applyChatScopeGate(
    { enabled: false, reason: "not_gate", gate: { enabled: false } },
    { matched: false }
  );
  assert.equal(r4.enabled, false);
  assert.equal(r4.reason, "not_gate");
}

// ---------- 严格超管 assertSuperuserAccess（mock KV） ----------
function mockUserEnv(mask) {
  const row = {
    value: { name: "u" },
    metadata: { type: Number(mask).toString(2), status: "1" },
  };
  const kv = {
    async get() {
      return null;
    },
    async getWithMetadata() {
      return { value: JSON.stringify(row), metadata: row.metadata };
    },
    async put() {},
    async delete() {},
  };
  return { dv_kv: kv };
}
{
  const phone = "13800000001";
  const superUser = await assertSuperuserAccess(mockUserEnv(0x01), phone);
  assert.equal(superUser.typeMask, 1);
  await assertSuperuserAccess(mockUserEnv(0x03), phone); // super | dbg 也含 super 位
  await assert.rejects(assertSuperuserAccess(mockUserEnv(0x02), phone), (e) => e.status === 403);
  await assert.rejects(assertSuperuserAccess(mockUserEnv(0), phone), (e) => e.status === 403);
  await assert.rejects(assertSuperuserAccess(mockUserEnv(0x40), phone), (e) => e.status === 403);
  await assert.rejects(assertSuperuserAccess(mockUserEnv(0x01), ""), (e) => e.status === 400);
}

// ---------- 语义向量纯函数 ----------
assert.equal(CHAT_SCOPE_SEMANTIC_THRESHOLD_DEFAULT, 0.68);
assert.equal(resolveChatScopeSemanticThreshold({}), 0.68);
assert.equal(resolveChatScopeSemanticThreshold({ CHAT_SCOPE_SEMANTIC_THRESHOLD: "0.5" }), 0.5);
assert.equal(resolveChatScopeSemanticThreshold({ CHAT_SCOPE_SEMANTIC_THRESHOLD: 2 }), 1);
assert.equal(resolveChatScopeSemanticThreshold({ CHAT_SCOPE_SEMANTIC_THRESHOLD: -1 }), 0);
assert.equal(resolveChatScopeSemanticThreshold({ CHAT_SCOPE_SEMANTIC_THRESHOLD: "abc" }), 0.68);
assert.equal(
  buildChatScopeEmbeddingText("售后服务", ["报修电话", " 质保 "]),
  "售后服务 报修电话 质保"
);
{
  const round = decodeFloat32Base64(encodeFloat32Base64([1, 0, -2.5, 0.001]));
  assert.equal(round.length, 4);
  assert.ok(Math.abs(round[0] - 1) < 1e-6);
  assert.ok(Math.abs(round[2] + 2.5) < 1e-6);
  assert.ok(Math.abs(round[3] - 0.001) < 1e-6);
  assert.equal(decodeFloat32Base64("!!!not-base64!!!"), null);
  assert.equal(decodeFloat32Base64(""), null);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.ok(Math.abs(cosineSimilarity([1, 1], [1, 1]) - 1) < 1e-9);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [-1, 0]) + 1) < 1e-9);
  assert.equal(cosineSimilarity([1], [1, 2]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
}

// ---------- 语义匹配（fake AI，768 维） ----------
function vec768(entries) {
  const v = new Array(768).fill(0);
  for (const [i, x] of Object.entries(entries)) v[Number(i)] = x;
  return v;
}
function fakeAiEnv(embedFn, counter) {
  return {
    AI: {
      async run(model, input) {
        if (counter) counter.calls += 1;
        const texts = Array.isArray(input.text) ? input.text : [input.text];
        if (counter) counter.texts.push(...texts.map(String));
        return { data: texts.map((t) => embedFn(String(t))) };
      },
    },
  };
}
function semanticEmbedFn(text) {
  if (text.includes("机器坏了") || text.includes("售后")) return vec768({ 1: 1 });
  if (text.includes("半相似")) return vec768({ 0: 0.5, 2: Math.sqrt(0.75) });
  if (text.includes("产品")) return vec768({ 0: 1 });
  return vec768({ 2: 1 });
}
function semanticD1(withEmbeddings) {
  const row = (id, topic, keywords, enabled, created_at, emb) => ({
    id,
    topic,
    keywords_json: JSON.stringify(keywords),
    enabled,
    embedding_b64: withEmbeddings ? emb : "",
    created_by: "13900000000",
    created_at,
    updated_at: created_at,
  });
  return new FakeTopicD1([
    row("s1", "售后服务", ["报修电话"], 1, 10, encodeFloat32Base64(vec768({ 1: 1 }))),
    row("s2", "产品有哪些", [], 1, 11, encodeFloat32Base64(vec768({ 0: 1 }))),
  ]);
}
{
  // 字面命中不调用 AI
  const counter = { calls: 0, texts: [] };
  const env = fakeAiEnv(semanticEmbedFn, counter);
  const hit = await getChatScopeMatch(env, semanticD1(true), "产品有哪些");
  assert.equal(hit.matched, true);
  assert.equal(hit.via, "topic");
  assert.equal(counter.calls, 0);

  // 字面未命中 + 高相似 → semantic 命中带 score
  const sem = await getChatScopeMatch(env, semanticD1(true), "机器坏了怎么处理");
  assert.equal(sem.matched, true);
  assert.equal(sem.via, "semantic");
  assert.equal(sem.topic_id, "s1");
  assert.ok(sem.score >= 0.9999);

  // 低于默认阈值 → 未命中；env 阈值覆盖可改变结果（cos=0.5）
  const low = await getChatScopeMatch(env, semanticD1(true), "半相似的问题");
  assert.equal(low.matched, false);
  const lowEnv = { ...env, CHAT_SCOPE_SEMANTIC_THRESHOLD: "0.4" };
  const lowHit = await getChatScopeMatch(lowEnv, semanticD1(true), "半相似的问题");
  assert.equal(lowHit.matched, true);
  assert.equal(lowHit.via, "semantic");
  assert.equal(lowHit.score, 0.5);

  // disabled 话题高相似不命中
  const offD1 = new FakeTopicD1([
    {
      id: "off1",
      topic: "保修政策",
      keywords_json: "[]",
      enabled: 0,
      embedding_b64: encodeFloat32Base64(vec768({ 1: 1 })),
      created_by: "",
      created_at: 1,
      updated_at: 1,
    },
  ]);
  assert.equal((await getChatScopeMatch(env, offD1, "机器坏了怎么处理")).matched, false);

  // AI 缺失/抛错 fail-open
  assert.equal((await getChatScopeMatch({}, semanticD1(true), "机器坏了怎么处理")).matched, false);
  const throwEnv = {
    AI: {
      async run() {
        throw new Error("ai_down");
      },
    },
  };
  assert.equal((await getChatScopeMatch(throwEnv, semanticD1(true), "机器坏了怎么处理")).matched, false);
}
{
  // embedding 缺失即时补算并 UPDATE；二次匹配不重复补算话题向量
  const counter = { calls: 0, texts: [] };
  const env = fakeAiEnv(semanticEmbedFn, counter);
  const d1 = semanticD1(false);
  const first = await getChatScopeMatch(env, d1, "机器坏了怎么处理");
  assert.equal(first.matched, true);
  assert.equal(first.via, "semantic");
  assert.ok(String(d1.rows.get("s1").embedding_b64 || "").length > 0);
  const topicEmbeds = () =>
    counter.texts.filter((t) => t.startsWith("售后服务")).length;
  assert.equal(topicEmbeds(), 1);
  const second = await getChatScopeMatch(env, d1, "机器坏了怎么处理");
  assert.equal(second.matched, true);
  assert.equal(topicEmbeds(), 1);
}
{
  // AI 超时（3s race）：fail-open 未命中且不超太久（允许测试机调度抖动）
  const slowEnv = {
    AI: {
      async run() {
        await new Promise((r) => setTimeout(r, 3200));
        return { data: [vec768({ 1: 1 })] };
      },
    },
  };
  const t0 = Date.now();
  const res = await getChatScopeMatch(slowEnv, semanticD1(true), "机器坏了怎么处理");
  assert.equal(res.matched, false);
  assert.ok(Date.now() - t0 < 4500, "embedding 超时应被 race 截断");
}

// ---------- CRUD 向量：save/update 生成、list semantic_ready 不泄露向量 ----------
{
  const d1 = new FakeTopicD1();
  const counter = { calls: 0, texts: [] };
  const env = fakeAiEnv((text) =>
    text.includes("另一个") ? vec768({ 6: 1 }) : vec768({ 5: 1 }), counter
  );
  const saved = await saveChatScopeTopic(
    d1,
    { topic: "新话题", keywords: ["k1"], enabled: 1, created_by: "13900000000" },
    env
  );
  assert.equal(saved.semantic_ready, true);
  assert.ok(!("embedding_b64" in saved));
  const stored1 = d1.rows.get(saved.id).embedding_b64;
  assert.ok(String(stored1 || "").length > 0);

  const updated = await updateChatScopeTopic(d1, saved.id, { topic: "另一个话题" }, env);
  assert.equal(updated.semantic_ready, true);
  const stored2 = d1.rows.get(saved.id).embedding_b64;
  assert.notEqual(stored2, stored1);

  const list = await listChatScopeTopics(d1);
  assert.equal(list.length, 1);
  assert.equal(list[0].semantic_ready, true);
  assert.ok(!("embedding_b64" in list[0]));

  // 无 env 保存 semantic_ready=false；ensure 补算后为 true
  const d1b = new FakeTopicD1();
  const plain = await saveChatScopeTopic(d1b, { topic: "新话题", keywords: [], enabled: 1 });
  assert.equal(plain.semantic_ready, false);
  const ensured = await ensureChatScopeTopicEmbeddings(env, d1b);
  assert.equal(ensured.semantic_available, true);
  assert.ok(ensured.updated >= 1);
  assert.equal((await listChatScopeTopics(d1b))[0].semantic_ready, true);
}

// ---------- applyChatScopeGate semantic score ----------
{
  const r = applyChatScopeGate(
    { enabled: false, reason: "not_gate", gate: { enabled: false } },
    { matched: true, topic_id: "s1", topic: "售后服务", via: "semantic", score: 0.9123 }
  );
  assert.equal(r.enabled, true);
  assert.equal(r.gate.scope_match_via, "semantic");
  assert.equal(r.gate.scope_score, 0.9123);

  const lit = applyChatScopeGate(
    { enabled: false, reason: "not_gate", gate: { enabled: false } },
    { matched: true, topic_id: "t1", topic: "产品有哪些", via: "topic" }
  );
  assert.equal(lit.gate.scope_score, undefined);
}

// ---------- AI 失败更新：旧向量清空 → semantic_ready=false → 后续补算按新话题命中 ----------
{
  const d1 = new FakeTopicD1();
  const okEnv = fakeAiEnv(() => vec768({ 5: 1 }));
  const saved = await saveChatScopeTopic(
    d1,
    { topic: "旧话题", keywords: ["k1"], enabled: 1, created_by: "13900000000" },
    okEnv
  );
  assert.equal(saved.semantic_ready, true);
  const oldEmb = d1.rows.get(saved.id).embedding_b64;
  assert.ok(String(oldEmb || "").length > 0);

  const failEnv = {
    AI: {
      async run() {
        throw new Error("ai_down");
      },
    },
  };
  // keywords 变更 + AI 失败：旧向量清空
  const updKw = await updateChatScopeTopic(d1, saved.id, { keywords: ["k2"] }, failEnv);
  assert.equal(updKw.semantic_ready, false);
  assert.ok(!d1.rows.get(saved.id).embedding_b64);

  // topic 变更 + AI 失败：仍清空（保持空）
  const updTopic = await updateChatScopeTopic(d1, saved.id, { topic: "全新话题" }, failEnv);
  assert.equal(updTopic.semantic_ready, false);
  assert.ok(!d1.rows.get(saved.id).embedding_b64);

  // 后续补算新向量（全新话题文本 → e7；消息 机器坏了 → e7）
  const goodEnv = fakeAiEnv((text) =>
    text.includes("全新话题") || text.includes("机器坏了") ? vec768({ 7: 1 }) : vec768({ 0: 1 })
  );
  const ensured = await ensureChatScopeTopicEmbeddings(goodEnv, d1, [saved.id]);
  assert.ok(ensured.updated >= 1);
  const newEmb = d1.rows.get(saved.id).embedding_b64;
  assert.ok(String(newEmb || "").length > 0);
  assert.notEqual(newEmb, oldEmb);
  assert.equal((await listChatScopeTopics(d1))[0].semantic_ready, true);

  const sem = await getChatScopeMatch(goodEnv, d1, "机器坏了怎么处理");
  assert.equal(sem.matched, true);
  assert.equal(sem.via, "semantic");
  assert.equal(sem.topic, "全新话题");

  // 仅 enabled 更新不清向量
  const beforeEmb = d1.rows.get(saved.id).embedding_b64;
  const toggled = await updateChatScopeTopic(d1, saved.id, { enabled: 0 }, failEnv);
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.semantic_ready, true);
  assert.equal(d1.rows.get(saved.id).embedding_b64, beforeEmb);
}

// ---------- 旧表缺 embedding_b64 列：带列查询报错后 legacy 字面回退 ----------
{
  const legacyD1 = seededD1();
  const origPrepare = legacyD1.prepare.bind(legacyD1);
  legacyD1.prepare = (sql) => {
    if (sql.startsWith("SELECT") && sql.includes("embedding_b64")) {
      throw new Error("no such column: embedding_b64");
    }
    return origPrepare(sql);
  };
  const hit = await getChatScopeMatch({}, legacyD1, "产品有哪些");
  assert.equal(hit.matched, true);
  assert.equal(hit.via, "topic");
  assert.equal(hit.topic_id, "t1");
  const miss = await getChatScopeMatch({}, legacyD1, "毫不相干的问题xyz");
  assert.equal(miss.matched, false);
}

// ---------- 静态断言 ----------
const apiSrc = fs.readFileSync(path.join(root, "functions/api/chat-scope-topics.js"), "utf8");
assert.ok(apiSrc.includes("assertSuperuserAccess"));
assert.ok(apiSrc.includes("ensureChatScopeTopicTable"));
assert.ok(apiSrc.includes("set_enabled"));
assert.ok(apiSrc.includes("ensureChatScopeTopicEmbeddings"));
assert.ok(!apiSrc.includes("assertOpsAccess"), "API 不得用宽松运维校验代替严格超管");

const schemaSrc = fs.readFileSync(path.join(root, "functions/lib/d1-schema.js"), "utf8");
assert.ok(schemaSrc.includes("agent_chat_scope_topics"));
assert.ok(schemaSrc.includes("ensureChatScopeTopicTable"));
const migrationSrc = fs.readFileSync(
  path.join(root, "migrations/0009_chat_scope_topics.sql"),
  "utf8"
);
assert.ok(migrationSrc.includes("CREATE TABLE IF NOT EXISTS agent_chat_scope_topics"));

const persistSrc = fs.readFileSync(
  path.join(root, "agent/functions/lib/agent-persist.js"),
  "utf8"
);
assert.ok(persistSrc.includes("applyChatScopeGate"));
assert.ok(persistSrc.includes("getChatScopeMatch"));
assert.ok(persistSrc.includes('scope = "topic"') || persistSrc.includes("scope: \"topic\"") || persistSrc.includes('gateSnap.scope = "topic"'));

const autoSrc = fs.readFileSync(path.join(root, "functions/lib/chat-auto-qa.js"), "utf8");
assert.ok(autoSrc.includes('conv.gate.scope === "topic"'));
assert.ok(autoSrc.includes("topicScope"));

const indexSrc = fs.readFileSync(path.join(root, "index.html"), "utf8");
assert.ok(indexSrc.includes('id="topNavChatScope"'));
assert.ok(indexSrc.includes('data-i18n="ops_chat_scope"'));
assert.ok(indexSrc.includes('ops_chat_scope: "聊天范围"'));
assert.ok(indexSrc.includes('ops_chat_scope: "Chat Scope"'));
assert.ok(indexSrc.includes("lib/user/chat-scope-admin-modal.js"));

const stubsSrc = fs.readFileSync(path.join(root, "lib/user/app-stubs.js"), "utf8");
assert.ok(stubsSrc.includes("window.userCanSeeChatScope"));
assert.ok(stubsSrc.includes("window.MASK_SUPERUSER"));
assert.ok(stubsSrc.includes('getElementById("topNavChatScope")'));

const migration10Src = fs.readFileSync(
  path.join(root, "migrations/0010_chat_scope_topic_embedding.sql"),
  "utf8"
);
assert.ok(migration10Src.includes("ADD COLUMN embedding_b64"));
const topicsSrc = fs.readFileSync(
  path.join(root, "functions/lib/chat-scope-topics.js"),
  "utf8"
);
assert.ok(topicsSrc.includes("PRAGMA table_info(agent_chat_scope_topics)"));
assert.ok(topicsSrc.includes("ALTER TABLE agent_chat_scope_topics ADD COLUMN embedding_b64"));
assert.ok(topicsSrc.includes("resolveChatScopeSemanticThreshold"));
assert.ok(topicsSrc.includes("ensureChatScopeTopicEmbeddings"));
assert.ok(topicsSrc.includes("embedding_b64 = NULL"));
assert.ok(persistSrc.includes("scope_score"));
assert.ok(persistSrc.includes("getChatScopeMatch(\n      env,"));

const modalSrc = fs.readFileSync(
  path.join(root, "lib/user/chat-scope-admin-modal.js"),
  "utf8"
);
assert.ok(modalSrc.includes("语义相似度"));
assert.ok(modalSrc.includes("/api/chat-scope-topics"));
assert.ok(modalSrc.includes("set_enabled"));
assert.ok(modalSrc.includes("userCanSeeChatScope"));
assert.ok(modalSrc.includes("topNavChatScope"));

console.log("test_chat_scope.mjs ok");
