import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import worker from "../src/index.mjs";
import { TaskStore } from "../src/task-store.mjs";
import { localChatModel, localMessages } from "../src/local-chat.mjs";
import { chatModelConfig, chatModelEndpoint } from "../src/chat-models.mjs";
import { draftReply } from "../src/llm.mjs";

const identity = { agent_id: "home-pc", protocol_version: 1, model: localChatModel };
const chatId = 12345678;
function fixture(t) {
  const db = new DatabaseSync(":memory:"); t.after(() => db.close());
  let now = 1_800_000_000_000, alarm, sequence = 100;
  t.mock.method(Date, "now", () => now);
  if (!crypto.subtle.timingSafeEqual) Object.defineProperty(crypto.subtle, "timingSafeEqual", { configurable: true, value: timingSafeEqual });
  const storage = { sql: { exec(query, ...args) { const rows = db.prepare(query).all(...args); return { toArray: () => rows }; } },
    getAlarm: async () => alarm ?? null, setAlarm: async (value) => { alarm = value; },
    transactionSync(callback) { db.exec("BEGIN"); try { const result = callback(); db.exec("COMMIT"); return result; }
      catch (cause) { db.exec("ROLLBACK"); throw cause; } } };
  const env = { LOCAL_IMAGE_SECRET: "fixture-shared-pairing-secret-for-local-chat", TELEGRAM_BOT_TOKEN: "fixture-bot",
    JARVIS_API_KEY: "fixture-paid-key", DEEPSEEK_API_KEY: "fixture-paid-key" };
  let store = new TaskStore({ storage }, env);
  env.TASK_STORE = { getByName: () => ({ fetch: (url, init) => store.fetch(new Request(url, init)) }) };
  const sends = [], cloud = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const target = new URL(url);
    if (target.hostname !== "api.telegram.org") { cloud.push(target.href); throw new Error("No paid cloud request is allowed"); }
    sends.push(JSON.parse(init.body)); return Response.json({ ok: true, result: { message_id: 900 } });
  });
  const receive = (text) => store.conversation.receive({ kind: "message", updateId: sequence++, chatId, text });
  const post = (action, data = {}, { signature = true, signPath } = {}) => {
    const path = "/bridge/chat/" + action, body = JSON.stringify({ ...identity, ...data }), timestamp = String(Math.floor(now / 1000));
    const digest = createHmac("sha256", env.LOCAL_IMAGE_SECRET).update(timestamp + "." + (signPath ?? path) + ".").update(body).digest("hex");
    return worker.fetch(new Request("https://fixture.invalid" + path, { method: "POST", body,
      headers: { "Content-Type": "application/json", "X-Bridge-Timestamp": timestamp,
        "X-Bridge-Signature": signature ? "sha256=" + digest : "sha256=" + "0".repeat(64) } }), env, {});
  };
  return { db, env, sends, cloud, receive, post, get store() { return store; },
    heartbeat: (phase = "idle", available = true) => post("heartbeat", { phase, available }),
    advance: (ms) => { now += ms; }, restart: () => { store = new TaskStore({ storage }, env); },
    async enqueue(text = "你好") { receive(text); await store.conversation.process(); return (await (await post("claim")).json()).task; } };
}

test("local selection persists, shows online status and cannot become a paid provider request", async (t) => {
  const f = fixture(t);
  const menu = f.receive("/model");
  assert.equal(menu.reply_markup.inline_keyboard.length, 8);
  assert.match(f.receive("/model local").reply, /本地|qwen/i);
  assert.match(f.receive("你好").reply, /离线/);
  assert.equal(f.store.conversation.selectedModel(chatId), "local");
  f.restart();
  await f.heartbeat("image");
  assert.match(f.receive("/status").reply, /生图占用显存/);
  assert.throws(() => chatModelEndpoint(chatModelConfig(f.env, "local")), /never a paid API/);
  await assert.rejects(draftReply(f.env, "hello", [], null, 1, "local"), /local_bridge_required/);
  assert.deepEqual(f.cloud, []);
});

test("history crosses model switches; a local result is delivered once and records actual token usage", async (t) => {
  const f = fixture(t); f.receive("/model local"); await f.heartbeat();
  const previous = [{ user: "测试代号是星河", assistant: "好的，星河。" }];
  f.store.sql.exec("UPDATE chat_state SET history=? WHERE chat_id=?", JSON.stringify(previous), chatId);
  const task = await f.enqueue("我的测试代号是什么？");
  assert.ok(task.messages.some((m) => m.content.includes("星河")));
  assert.equal(task.model, localChatModel);
  const data = { task_id: task.task_id, lease_token: task.lease_token, reply: "测试代号是星河。", prompt_tokens: 61, completion_tokens: 12 };
  assert.equal((await f.post("result", data)).status, 200);
  assert.equal((await f.post("result", data)).status, 200);
  await f.store.conversation.process();
  assert.equal(f.sends.length, 1);
  const history = f.store.conversation.chat(chatId).history;
  assert.equal(history.length, 2); assert.equal(history[1].assistant, data.reply);
  assert.equal(f.store.first("SELECT COUNT(*) AS n FROM model_usage").n, 1);
  assert.equal(f.store.first("SELECT completion_tokens FROM model_usage").completion_tokens, 12);
  f.receive("/model sol"); assert.deepEqual(f.store.conversation.chat(chatId).history, history);
  assert.deepEqual(f.cloud, []);
});

test("clearing or switching while a task is claimed prevents a late reply from restoring history", async (t) => {
  const f = fixture(t); f.receive("/model local"); await f.heartbeat();
  const task = await f.enqueue();
  f.receive("/clear");
  const current = await (await f.post("claim", { task_id: task.task_id, lease_token: task.lease_token })).json();
  assert.equal(current.task, null);
  await f.post("result", { task_id: task.task_id, lease_token: task.lease_token, reply: "old private reply" });
  assert.deepEqual(f.store.conversation.chat(chatId).history, []);
  assert.equal(f.sends.length, 0);
  const next = await f.enqueue("下一题"); f.receive("/model sol");
  await f.post("result", { task_id: next.task_id, lease_token: next.lease_token, reply: "also stale" });
  assert.deepEqual(f.store.conversation.chat(chatId).history, []);
  assert.equal(f.store.conversation.selectedModel(chatId), "sol");
});

test("a newer message cancels the pending local task and preserves the unanswered user context", async (t) => {
  const f = fixture(t); f.receive("/model local"); await f.heartbeat();
  const old = await f.enqueue("第一部分");
  const next = await f.enqueue("再加第二部分");
  assert.notEqual(old.task_id, next.task_id);
  assert.ok(next.messages.some((m) => m.role === "user" && m.content === "第一部分"));
  await f.post("result", { task_id: old.task_id, lease_token: old.lease_token, reply: "late old answer" });
  assert.ok(f.store.conversation.chat(chatId).history.every((turn) => turn.assistant !== "late old answer"));
});

test("DO restart restores the same lease and waiting local work never calls a cloud model", async (t) => {
  const f = fixture(t); f.receive("/model local"); await f.heartbeat();
  const first = await f.enqueue(); f.restart();
  const restored = await (await f.post("claim")).json();
  assert.equal(restored.newly_claimed, false);
  assert.equal(restored.task.lease_token, first.lease_token);
  await f.store.conversation.process();
  assert.equal(f.store.first("SELECT state FROM telegram_updates WHERE model_id='local'").state, "processing");
  assert.deepEqual(f.cloud, []);
});

test("deadline expiry sends an explicit local failure without changing the selected model", async (t) => {
  const f = fixture(t); f.receive("/model local"); await f.heartbeat(); await f.enqueue();
  f.advance(301_000); f.store.localChat.expire(); await f.store.conversation.process();
  assert.match(f.sends[0].text, /超时.*|没有自动切换收费模型/);
  assert.equal(f.store.conversation.selectedModel(chatId), "local");
  assert.deepEqual(f.cloud, []);
});

test("local transport requires valid pairing, path-bound signatures and the exact lease; tools are rejected", async (t) => {
  const f = fixture(t);
  assert.equal((await f.post("heartbeat", { phase: "idle", available: true }, { signature: false })).status, 401);
  assert.equal((await f.post("heartbeat", { phase: "idle", available: true }, { signPath: "/bridge/images/heartbeat" })).status, 401);
  assert.equal((await f.post("heartbeat", { phase: "idle", available: true, model: "cloud-model" })).status, 400);
  await f.heartbeat(); f.receive("/model local"); const task = await f.enqueue();
  assert.equal((await f.post("result", { task_id: task.task_id, lease_token: "wrong", reply: "no" })).status, 409);
  assert.equal((await f.post("result", { task_id: task.task_id, lease_token: task.lease_token, reply: "no", proposal: { tool: "project_edit" } })).status, 400);
  assert.equal(f.store.first("SELECT state FROM local_chat_tasks").state, "claimed");
});

test("authenticated deployment probes use fixed history and never send Telegram messages", async (t) => {
  const f = fixture(t); await f.heartbeat();
  const probe = await (await f.post("probe")).json();
  const task = (await (await f.post("claim")).json()).task;
  assert.equal(task.task_id, probe.task_id);
  assert.ok(task.messages.some((m) => m.role === "assistant" && m.content.includes("LOCAL_CHAT_OK")));
  await f.post("result", { task_id: task.task_id, lease_token: task.lease_token, reply: "LOCAL_CHAT_OK" });
  const result = await (await f.post("probe", { task_id: task.task_id })).json();
  assert.equal(result.state, "completed"); assert.equal(result.reply, "LOCAL_CHAT_OK");
  assert.equal(f.sends.length, 0); assert.equal(f.store.first("SELECT COUNT(*) AS n FROM chat_state").n, 0);
});

test("local history stays bounded, keeps recent turns and rejects oversized current input", () => {
  const history = Array.from({ length: 12 }, (_, i) => ({ user: "问".repeat(300) + i, assistant: "答".repeat(300) + i }));
  const messages = localMessages("现在的问题", history);
  assert.ok(new TextEncoder().encode(JSON.stringify(messages)).length <= 5600);
  assert.ok(messages[0].content.includes("聪明、自然、有主见"));
  assert.equal(messages.at(-1).content, "现在的问题");
  assert.throws(() => localMessages("长".repeat(800)), /分段/);
  assert.equal(history.length, 12);
  const continuation = localMessages("继续", [{ user: "此前问题".repeat(200), assistant: "长回复".repeat(900) + "last-detail" }]);
  assert.ok(continuation.some((m) => m.role === "assistant" && m.content.endsWith("last-detail")));
  assert.ok(new TextEncoder().encode(JSON.stringify(continuation)).length <= 5600);
});


test("local chat preserves ten short turns and states its actual capabilities", () => {
  const messages = localMessages("continue", Array.from({length: 10}, () => ({user:"hi", assistant:"hello"})));
  assert.equal(messages.length, 22);
  assert.match(messages[0].content, /没有执行命令、修改文件、联网、生图或安排任务的工具/);
});


test("Telegram Arcabox model keeps provider routing and image capability separate from Jarvis", () => {
  const env = {ARCABOX_API_KEY:"fixture-arcabox", JARVIS_API_KEY:"fixture-jarvis"};
  const arc = chatModelConfig(env, "fangzhou"), jarvis = chatModelConfig(env, "sol");
  assert.equal(arc.model, jarvis.model);
  assert.equal(arc.imageInput, "responses");
  assert.equal(chatModelEndpoint(arc).href, "https://arcabox.org/v1/responses");
  assert.equal(arc.apiKey, env.ARCABOX_API_KEY);
  assert.equal(jarvis.apiKey, env.JARVIS_API_KEY);
  assert.equal(chatModelConfig({JARVIS_API_KEY:"fixture"}, "fangzhou").apiKey, undefined);
});


test("6.2 routes agree between Telegram and trusted task executors without credential fallback", async () => {
  const tasks = await import("../../.github/scripts/model-provider.mjs");
  for (const id of ["sol62", "fangzhou", "fangzhou62", "fangzhou63"]) {
    const env = {JARVIS_API_KEY:"fixture-jarvis", ARCABOX_API_KEY:"fixture-arcabox"};
    const chat = chatModelConfig(env, id), task = tasks.chatModelConfig(env, id);
    assert.equal(task.model, chat.model);
    assert.equal(tasks.chatModelEndpoint(task).href, chatModelEndpoint(chat).href);
    assert.equal(task.apiKey, chat.apiKey);
    assert.equal(task.api, "responses");
    assert.equal(chat.imageInput, "responses");
    assert.equal(tasks.chatModelConfig({}, id).apiKey, undefined);
  }
});
