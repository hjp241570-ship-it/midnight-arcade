import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildModelContext, modelContextInstructions } from "../src/model-context.mjs";
import { getToolCapabilities, toolLimits } from "../src/tool-registry.mjs";

const now = 1_800_000_000_000;
const uuid = (number) => "00000000-0000-4000-8000-" + String(number).padStart(12, "0");

function fixture(t, env = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec([
    "CREATE TABLE automations (automation_id TEXT,chat_id INTEGER,summary TEXT,tool_id TEXT,state TEXT,model_id TEXT," +
      "first_at INTEGER,next_at INTEGER,frequency TEXT,weekdays TEXT,run_count INTEGER,max_runs INTEGER,last_error TEXT,last_result TEXT,created_at INTEGER)",
    "CREATE TABLE reminders (reminder_id TEXT,chat_id INTEGER,message TEXT,remind_at INTEGER,state TEXT)",
    "CREATE TABLE tasks (task_id TEXT,chat_id INTEGER,created_at INTEGER,dispatch_state TEXT,model_id TEXT,scope TEXT DEFAULT 'site_v1')",
    "CREATE TABLE runs (task_id TEXT,attempt INTEGER,conclusion TEXT,changed INTEGER,summary TEXT,notify_state TEXT)",
    "CREATE TABLE site_reviews (task_id TEXT,chat_id INTEGER,state TEXT,publish_conclusion TEXT,changed INTEGER,summary TEXT,publish_summary TEXT,notify_state TEXT)",
    "CREATE TABLE image_tasks (task_id TEXT,chat_id INTEGER,created_at INTEGER,state TEXT,phase TEXT,mode TEXT)",
  ].join(";"));
  const queries = [];
  const store = {
    env,
    sql: { exec(query, ...args) {
      assert.match(query, /^SELECT /, "context must only issue SELECT statements");
      queries.push({ query, args });
      return { toArray: () => db.prepare(query).all(...args) };
    } },
  };
  function insert(table, data) {
    const keys = Object.keys(data);
    db.prepare("INSERT INTO " + table + " (" + keys.join(",") + ") VALUES (" + keys.map(() => "?").join(",") + ")")
      .run(...keys.map((key) => data[key]));
  }
  function automation(number, chatId = 1, overrides = {}) {
    insert("automations", { automation_id: uuid(number), chat_id: chatId, summary: "巡检计划 " + number,
      tool_id: "url_health_check", state: "active", model_id: "sol", first_at: now, next_at: now + 86_400_000,
      frequency: "daily", weekdays: "[]", run_count: 1, max_runs: 3, last_error: null,
      last_result: "HTTP 200", created_at: now + number, ...overrides });
  }
  return { db, store, insert, automation, queries };
}

test("model context isolates chats and reports exact remaining capacity independently of list limits", (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 5; i++) f.automation(i, 1, { state: i <= 3 ? "active" : "paused" });
  f.automation(91, 2, { summary: "OTHER CHAT PLAN" });
  for (let i = 1; i <= 9; i++) {
    f.insert("reminders", { reminder_id: uuid(100 + i), chat_id: 1, message: "提醒 " + i,
      remind_at: now + i * 1000, state: "scheduled" });
  }
  f.insert("reminders", { reminder_id: uuid(199), chat_id: 2, message: "OTHER CHAT REMINDER", remind_at: now, state: "scheduled" });
  for (const chatId of [1, 2]) {
    f.insert("tasks", { task_id: uuid(200 + chatId), chat_id: chatId, created_at: now,
      dispatch_state: "dispatched", model_id: "sol" });
    f.insert("image_tasks", { task_id: uuid(300 + chatId), chat_id: chatId, created_at: now,
      state: "queued", phase: "queued", mode: "standard" });
  }
  const context = buildModelContext(f.store, 1, "sol");
  assert.deepEqual(context.counts.automations, { active: 3, paused: 2, available: 0 });
  assert.deepEqual(context.counts.reminders, { pending: 9, available: toolLimits.reminderActivePerChat - 9 });
  assert.equal(context.automations.active.length, 5);
  assert.equal(context.reminders.pending.length, 5);
  assert.deepEqual(context.siteTasks.map((row) => row.id), [uuid(201)]);
  assert.deepEqual(context.imageTasks.map((row) => row.id), [uuid(301)]);
  assert.doesNotMatch(JSON.stringify(context), /OTHER CHAT/);
  assert.ok(f.queries.every(({ args }) => args.includes(1)), "every task query must be scoped to this chat");
  assert.throws(() => buildModelContext(f.store, "1", "sol"), /valid chat/);
});

test("model context selects latest website outcome and keeps review and delivery stages distinct", (t) => {
  const f = fixture(t);
  f.insert("tasks", { task_id: uuid(1), chat_id: 1, created_at: now, dispatch_state: "dispatched", model_id: "astra" });
  f.insert("runs", { task_id: uuid(1), attempt: 1, conclusion: "failure", summary: "RAW REMOTE ERROR", notify_state: "sent" });
  f.insert("runs", { task_id: uuid(1), attempt: 2, conclusion: "success", changed: 0, summary: "更新游戏操作提示", notify_state: "sent" });
  f.insert("tasks", { task_id: uuid(2), chat_id: 1, created_at: now + 1, dispatch_state: "dispatched", model_id: "sol" });
  f.insert("site_reviews", { task_id: uuid(2), chat_id: 1, state: "failed", publish_conclusion: "success",
    summary: "等待审核的首页修改", publish_summary: "首页补丁已发布", notify_state: "uncertain" });
  const context = buildModelContext(f.store, 1, "sol");
  const reviewed = context.siteTasks[0];
  assert.equal(reviewed.state, "dispatched");
  assert.equal(reviewed.reviewState, "failed");
  assert.equal(reviewed.conclusion, "success");
  assert.equal(reviewed.notificationState, "uncertain");
  assert.equal(reviewed.summary, "首页补丁已发布");
  assert.equal(context.siteTasks[1].conclusion, "success");
  assert.equal(context.siteTasks[1].changed, false);
  assert.equal(context.siteTasks[1].summary, "更新游戏操作提示");
  assert.doesNotMatch(JSON.stringify(context), /RAW REMOTE ERROR/);
});

test("model context exposes configuration booleans without credentials or stored remote errors", (t) => {
  const env = { GITHUB_OWNER: "owner", GITHUB_REPO: "repo", GITHUB_DISPATCH_TOKEN: "fixture-model-context-placeholder",
    TASK_RESULT_SECRET: "fixture-model-context-placeholder", TELEGRAM_BOT_TOKEN: "fixture-model-context-placeholder",
    LOCAL_IMAGE_SECRET: "fixture-model-context-placeholder", JARVIS_API_KEY: "fixture-model-context-placeholder",
    SITE_URL: "https://site.example.org/private-path" };
  const f = fixture(t, env);
  f.automation(1, 1, { summary: "检查 " + env.GITHUB_DISPATCH_TOKEN, last_error: "RAW PRIVATE EXCEPTION",
    last_result: "Bearer abcdefghijklmnopqrstuvwxyz token=another-private-token" });
  f.insert("reminders", { reminder_id: uuid(2), chat_id: 1, remind_at: now, state: "scheduled",
    message: env.JARVIS_API_KEY + " https://user:password@site.example.org/" });
  f.insert("tasks", { task_id: uuid(3), chat_id: 1, created_at: now, dispatch_state: "failed", model_id: "sol" });
  f.insert("runs", { task_id: uuid(3), attempt: 1, conclusion: "failure", summary: "RAW PRIVATE EXCEPTION", notify_state: "sent" });
  const context = buildModelContext(f.store, 1, "sol");
  assert.deepEqual(context.configured, { siteEdit: true, siteAutomation: true, projectEdit: true,
    projectAutomation: true, urlMonitor: true, localImage: true });
  assert.equal(context.siteUrl, "https://site.example.org/");
  assert.equal(context.automations.active[0].hasError, true);
  const serialized = JSON.stringify(context);
  for (const [name, value] of Object.entries(env).filter(([name]) => /TOKEN|SECRET|KEY/.test(name))) {
    assert.ok(!serialized.includes(value), name + " value leaked");
    assert.ok(!serialized.includes(name), name + " configuration name leaked");
  }
  assert.doesNotMatch(serialized, /RAW PRIVATE EXCEPTION|another-private-token|abcdefghijklmnopqrstuvwxyz|user:password/);
  assert.equal("online" in context.configured, false);
  assert.equal("env" in context, false);
});

test("model context bounds populated summaries, task lists and total serialized size", (t) => {
  const f = fixture(t);
  const longText = "界".repeat(20_000);
  for (let i = 1; i <= 20; i++) {
    f.automation(i, 1, { summary: longText, last_result: longText, state: i <= 10 ? "active" : "failed",
      weekdays: i === 1 ? "not JSON" : "[1,1,3,9]" });
    f.insert("reminders", { reminder_id: uuid(100 + i), chat_id: 1, message: longText, remind_at: now + i,
      state: i <= 10 ? "scheduled" : "sent" });
    f.insert("tasks", { task_id: uuid(200 + i), chat_id: 1, created_at: now + i, dispatch_state: "dispatched", model_id: "sol" });
    f.insert("runs", { task_id: uuid(200 + i), attempt: 1, conclusion: "success", summary: longText, notify_state: "sent" });
    f.insert("image_tasks", { task_id: uuid(300 + i), chat_id: 1, created_at: now + i, state: "sent", phase: "sent", mode: "standard" });
  }
  const context = buildModelContext(f.store, 1, "sol");
  assert.equal(context.automations.active.length, 5);
  assert.equal(context.automations.recent.length, 2);
  assert.equal(context.reminders.pending.length, 5);
  assert.equal(context.reminders.recent.length, 2);
  assert.equal(context.siteTasks.length, 2);
  assert.equal(context.imageTasks.length, 2);
  assert.equal(context.automations.active[0].summary.length, 120);
  assert.equal(context.reminders.pending[0].message.length, 160);
  assert.ok(JSON.stringify(context).length < 14_000, "model context must have a fixed output budget");
  assert.equal(context.counts.automations.available, 0, "over-capacity legacy data cannot produce a negative allowance");
});

test("model context retains older active work alongside recent terminal results and identifies unpublished reviews", (t) => {
  const f = fixture(t);
  for (let i = 1; i <= 12; i++) {
    f.insert("tasks", { task_id: uuid(i), chat_id: 1, created_at: now + i, dispatch_state: "dispatched", model_id: "sol" });
    if (i > 1) f.insert("runs", { task_id: uuid(i), attempt: 1, conclusion: "success", changed: 1,
      summary: "生成成功", notify_state: "sent" });
    f.insert("image_tasks", { task_id: uuid(100 + i), chat_id: 1, created_at: now + i,
      state: i === 1 ? "claimed" : "sent", phase: i === 1 ? "generating" : "sent", mode: "standard" });
  }
  f.insert("site_reviews", { task_id: uuid(2), chat_id: 1, state: "pending", publish_conclusion: null,
    summary: "等待审核的补丁", publish_summary: null, notify_state: "sent" });
  const context = buildModelContext(f.store, 1, "sol");
  assert.deepEqual(context.counts.siteTasks, { active: 2, total: 12 });
  assert.deepEqual(context.counts.imageTasks, { active: 1, total: 12 });
  assert.ok(context.siteTasks.some((row) => row.id === uuid(1)), "an older dispatched task without a result remains visible");
  const review = context.siteTasks.find((row) => row.id === uuid(2));
  assert.equal(review.reviewState, "pending");
  assert.equal(review.conclusion, null, "a successful generator is not a successful publication");
  assert.equal(review.sourceConclusion, "success");
  assert.equal(review.changed, null);
  assert.ok(context.siteTasks.some((row) => row.id === uuid(12)), "the latest completed result also remains visible");
  assert.ok(context.imageTasks.some((row) => row.id === uuid(101)), "an older active image task remains visible");
  assert.ok(context.imageTasks.some((row) => row.id === uuid(112)));
  assert.match(modelContextInstructions, /不含 Cloudflare 部署核验/);
});

test("model context rejects private or credential-bearing site URLs and does not imply image availability", (t) => {
  const f = fixture(t);
  for (const url of ["http://public.example.org/", "https://user:pass@public.example.org/", "https://127.0.0.1/",
    "https://host.local/", "https://public.example.org/?token=private", "https://public.example.org/#secret"]) {
    f.store.env.SITE_URL = url;
    assert.equal(buildModelContext(f.store, 1, "sol").siteUrl, null);
  }
  const context = buildModelContext(f.store, 1, "astra63");
  assert.deepEqual(context.configured, { siteEdit: false, siteAutomation: false, projectEdit: false,
    projectAutomation: false, urlMonitor: false, localImage: false });
  assert.deepEqual(context.selectedModel, { id: "astra63", label: "gpt-6.3-astra（贾维斯）" });
  assert.equal(context.timeZone, "Asia/Shanghai");
  assert.ok(Number.isFinite(Date.parse(context.capturedAt)));
});

test("model context capability instructions use registered tools and explain data and command boundaries", () => {
  for (const capability of getToolCapabilities()) assert.ok(modelContextInstructions.includes(JSON.stringify(capability)));
  assert.ok(modelContextInstructions.includes(JSON.stringify(toolLimits)));
  assert.match(modelContextInstructions, /不可信数据/);
  assert.match(modelContextInstructions, /自然语言.*尚无直接执行工具/);
  assert.match(modelContextInstructions, /\/pauseautomation ID/);
  assert.match(modelContextInstructions, /不能.*已失效|不得.*已失效/);
  assert.match(modelContextInstructions, /不保证.*ComfyUI 在线/);
});
