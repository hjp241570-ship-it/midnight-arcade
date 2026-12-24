import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../src/index.mjs";
import { TaskStore } from "../src/task-store.mjs";
import { normalizeToolProposal } from "../src/tool-registry.mjs";
import { fetchModelCompletion } from "../src/model-usage.mjs";
import "./responses-client.test.mjs";
import "./llm-models.test.mjs";
import "./model-context.test.mjs";
import "./telegram-media.test.mjs";

const chatId = 12345678;
const runId = 45678901;
const publishRunId = runId + 1;
const commit = "a".repeat(40);
const inboundJpeg = Buffer.from("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z", "base64");
const inboundPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gT8AAAAASUVORK5CYII=", "base64");

function inboundPhoto(caption) {
  return { photo: [
    { file_id: "photo-small", width: 32, height: 32, file_size: inboundJpeg.length },
    { file_id: "photo-main", width: 640, height: 480, file_size: inboundJpeg.length },
  ], ...(caption === undefined ? {} : { caption }) };
}

function visionReply(reply = "图片里是一张测试图片。", proposal = null) {
  return Response.json({ status: "completed", output: [{ type: "message", role: "assistant",
    content: [{ type: "output_text", text: JSON.stringify({ reply, proposal }) }] }] });
}

function fixture(t, options = {}) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let now = 1_800_000_000_000;
  let alarmAt;
  t.mock.method(Date, "now", () => now);
  if (!crypto.subtle.timingSafeEqual) {
    Object.defineProperty(crypto.subtle, "timingSafeEqual", { configurable: true, value: timingSafeEqual });
  }

  const storage = {
    sql: {
      exec: (query, ...args) => {
        // Cloudflare executes SQL eagerly even when a cursor is ignored.
        const compoundTerms = (query.match(/\bUNION(?:\s+ALL)?\b/gi) ?? []).length + 1;
        if (compoundTerms > 5) throw new Error("too many terms in compound SELECT: SQLITE_ERROR");
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
    getAlarm: async () => alarmAt ?? null,
    setAlarm: async (time) => { alarmAt = time; },
    transactionSync: (callback) => {
      db.exec("BEGIN");
      try {
        const result = callback();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const dispatches = [];
  const dispatchPaths = [];
  const lookups = [];
  const messages = [];
  const edits = [];
  const photos = [];
  const progressEdits = [];
  const modelRequests = [];
  const healthRequests = [];
  const mediaRequests = [];
  const mediaDownloads = [];
  const effects = [];
  const env = {
    GITHUB_OWNER: "test-owner",
    GITHUB_REPO: "test-repo",
    GITHUB_DISPATCH_TOKEN: "fixture-dispatch",
    TELEGRAM_WEBHOOK_SECRET: "fixture-telegram-header",
    ALLOWED_TG_ID: String(chatId),
    TELEGRAM_BOT_TOKEN: "fixture-telegram",
    DEEPSEEK_API_KEY: "fixture-model",
    JARVIS_API_KEY: "fixture-jarvis",
    TASK_RESULT_SECRET: "fixture-result-signature",
    GITHUB_WEBHOOK_SECRET: "fixture-webhook-signature",
    LOCAL_IMAGE_SECRET: "fixture-local-image",
    SITE_URL: "https://xingxi.ggff.net/",
    ...options.env,
    TASK_STORE: {
      getByName: (name) => {
        assert.equal(name, "midnight-arcade");
        return { fetch: (url, init) => store.fetch(new Request(url, init)) };
      },
    },
  };
  options.beforeStore?.(db);
  let store = new TaskStore({ storage }, env);
  const initialModel = Object.hasOwn(options, "initialModel") ? options.initialModel : "deepseek";
  if (initialModel) {
    db.prepare("INSERT INTO chat_model_settings(chat_id, model_id) VALUES(?, ?)").run(chatId, initialModel);
  }

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "manual");
    if (url.pathname.endsWith("/responses")) {
      const body = JSON.parse(init.body);
      modelRequests.push({ url, body, signal: init.signal });
      if (options.responses) return options.responses(body);
      return Response.json({ status: "completed", model: body.model, output: [{ type: "message", role: "assistant",
        content: [{ type: "output_text", text: JSON.stringify({ reply: "这是普通回复。", proposal: null }) }] }] });
    }
    if (url.pathname.endsWith("/chat/completions")) {
      const body = JSON.parse(init.body);
      modelRequests.push({ url, body, signal: init.signal });
      if (options.model) return options.model(body);
      return modelReply("这是普通回复。");
    }
    if (url.hostname === "api.github.com" && url.pathname.endsWith("/dispatches")) {
      const payload = JSON.parse(init.body);
      dispatches.push(payload);
      dispatchPaths.push(url.pathname);
      if (options.dispatch) return options.dispatch({ url, payload });
      return Response.json({ workflow_run_id: url.pathname.includes("publish-evolve.yml") ? publishRunId : runId });
    }
    if (url.hostname === "api.github.com" && url.pathname.endsWith("/runs")) {
      lookups.push(url);
      if (options.runs) return options.runs(url);
      const isPublish = url.pathname.includes("publish-evolve.yml");
      return Response.json({
        workflow_runs: [{ id: isPublish ? publishRunId : runId,
          display_title: (isPublish ? "Publish Telegram " : "Telegram ") + task().task_id }],
      });
    }
    if (url.hostname !== "api.telegram.org") {
      healthRequests.push({ url, init });
      if (options.health) return options.health(url, init);
      return new Response(null, { status: 204 });
    }
    assert.equal(url.hostname, "api.telegram.org");
    if (url.pathname.endsWith("/getFile")) {
      const payload = JSON.parse(init.body);
      mediaRequests.push({ url, init, payload });
      if (options.getFile) return options.getFile(payload, init);
      const png = payload.file_id.includes("png");
      return Response.json({ ok: true, result: { file_id: payload.file_id,
        file_path: png ? "documents/fixture.png" : "photos/fixture.jpg",
        file_size: png ? inboundPng.length : inboundJpeg.length } });
    }
    if (url.pathname.startsWith("/file/")) {
      mediaDownloads.push({ url, init });
      if (options.downloadImage) return options.downloadImage(url, init);
      const png = url.pathname.endsWith(".png");
      return new Response(png ? inboundPng : inboundJpeg, {
        headers: { "Content-Type": png ? "image/png" : "image/jpeg" },
      });
    }
    if (url.pathname.endsWith("/sendPhoto")) {
      photos.push(init.body);
      if (options.photo) return options.photo(init.body);
      return Response.json({ ok: true, result: { message_id: 1000 + photos.length } });
    }
    if (url.pathname.endsWith("/editMessageText")) {
      const payload = JSON.parse(init.body);
      progressEdits.push(payload);
      if (options.progress) return options.progress(payload);
      return Response.json({ ok: true, result: { message_id: payload.message_id } });
    }
    if (url.pathname.endsWith("/editMessageReplyMarkup")) {
      edits.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: true });
    }
    assert.ok(url.pathname.endsWith("/sendMessage"));
    messages.push(JSON.parse(init.body));
    if (options.progress && /^(768 预览|1024 生图) · /.test(messages.at(-1).text)) return options.progress(messages.at(-1));
    if (options.telegram) return options.telegram();
    return Response.json({ ok: true, result: { message_id: messages.length } });
  });

  const task = () => db.prepare("SELECT * FROM tasks LIMIT 1").get();
  const run = () => db.prepare("SELECT * FROM runs ORDER BY attempt DESC LIMIT 1").get();
  const chat = () => db.prepare("SELECT * FROM chat_state WHERE chat_id = ?").get(chatId);
  async function seedTask(updateId = 100) {
    store.enqueueTask(updateId, chatId, "修改首页", "deepseek");
    await store.schedule();
  }
  function request(path, payload, headers = {}) {
    return worker.fetch(new Request("https://commander.example" + path, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    }), env, { waitUntil: (promise) => effects.push(promise) });
  }
  function sendText(text, updateId = 100, senderId = chatId, secret = env.TELEGRAM_WEBHOOK_SECRET,
    targetChat = { id: chatId, type: "private" }) {
    return request("/telegram", {
      update_id: updateId,
      message: { from: { id: senderId }, chat: targetChat, text },
    }, { "X-Telegram-Bot-Api-Secret-Token": secret });
  }
  function sendMedia(media, updateId = 7_000) {
    return request("/telegram", { update_id: updateId,
      message: { from: { id: chatId }, chat: { id: chatId, type: "private" }, ...media },
    }, { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET });
  }
  function callback(action, proposal, updateId, senderId = chatId, targetChat = { id: chatId, type: "private" }) {
    return request("/telegram", {
      update_id: updateId,
      callback_query: {
        id: "query-" + updateId,
        from: { id: senderId },
        message: { message_id: proposal.messageId, chat: targetChat },
        data: action === "model" ? "model:" + proposal.modelId + ":" + proposal.menuId
          : action + ":" + proposal.id,
      },
    }, { "X-Telegram-Bot-Api-Secret-Token": env.TELEGRAM_WEBHOOK_SECRET });
  }
  function report(changed = true, { secret = env.TASK_RESULT_SECRET, timestamp, taskId = task().task_id,
    resultRunId = runId, attempt = 1 } = {}) {
    const payload = {
      task_id: taskId, run_id: resultRunId, run_attempt: attempt, changed,
      commit_sha: changed ? commit : null, summary: "已更新首页配色",
    };
    timestamp ??= String(Math.floor(now / 1000));
    const signature = createHmac("sha256", secret).update(timestamp + ".")
      .update(JSON.stringify(payload)).digest("hex");
    return request("/callbacks/task-result", payload, {
      "X-Task-Timestamp": timestamp,
      "X-Task-Signature": "sha256=" + signature,
    });
  }
  function reportUsage(calls, { secret = env.TASK_RESULT_SECRET, timestamp, taskId = task().task_id,
    resultRunId = runId, attempt = 1, pitfalls } = {}) {
    const payload = {
      task_id: taskId, run_id: resultRunId, run_attempt: attempt, calls,
      ...(pitfalls !== undefined ? { pitfalls } : {}),
    };
    timestamp ??= String(Math.floor(now / 1000));
    const signature = createHmac("sha256", secret).update(timestamp + ".")
      .update(JSON.stringify(payload)).digest("hex");
    return request("/callbacks/model-usage", payload, {
      "X-Task-Timestamp": timestamp, "X-Task-Signature": "sha256=" + signature,
    });
  }
  function authorizeAutomation({ automationId, taskId = task().task_id, workflowRunId = runId,
    attempt = 1, secret = env.TASK_RESULT_SECRET } = {}) {
    const payload = { task_id: taskId, automation_id: automationId, run_id: workflowRunId, run_attempt: attempt };
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", secret).update(timestamp + ".").update(body).digest("hex");
    return request("/callbacks/automation-authorize", payload, {
      "X-Task-Timestamp": timestamp, "X-Task-Signature": "sha256=" + signature,
    });
  }
  function authorizeProject({ taskId = task().task_id, workflowRunId = runId,
    attempt = 1, secret = env.TASK_RESULT_SECRET } = {}) {
    const payload = { task_id: taskId, run_id: workflowRunId, run_attempt: attempt };
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", secret).update(timestamp + ".")
      .update(JSON.stringify(payload)).digest("hex");
    return request("/callbacks/project-authorize", payload, {
      "X-Task-Timestamp": timestamp, "X-Task-Signature": "sha256=" + signature,
    });
  }
  function completed(conclusion, { attempt = 1, secret = env.GITHUB_WEBHOOK_SECRET, repo,
    workflowPath = ".github/workflows/evolve.yml", resultRunId = runId, title } = {}) {
    const payload = {
      action: "completed",
      repository: { full_name: repo ?? env.GITHUB_OWNER + "/" + env.GITHUB_REPO },
      workflow: { path: workflowPath },
      workflow_run: {
        id: resultRunId, run_attempt: attempt, head_branch: "main", event: "workflow_dispatch",
        display_title: title ?? (workflowPath.endsWith("publish-evolve.yml")
          ? "Publish Telegram " + task().task_id : "Telegram " + task().task_id), conclusion,
      },
    };
    const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
    return request("/callbacks/github", payload, {
      "X-GitHub-Event": "workflow_run",
      "X-Hub-Signature-256": "sha256=" + signature,
    });
  }
  function reviewReady(overrides = {}, secret = env.TASK_RESULT_SECRET) {
    const payload = {
      task_id: task().task_id,
      source_run_id: runId,
      source_attempt: 1,
      artifact_id: 7890123,
      base_commit: commit,
      summary: "首页和公共样式调整",
      preview: "@@ -1 +1 @@\n-旧内容\n+新内容",
      files: ["index.html", "css/site.css", "games/guess.html"],
      ...overrides,
    };
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(now / 1000));
    const signature = createHmac("sha256", secret).update(timestamp + ".")
      .update(body).digest("hex");
    return worker.fetch(new Request("https://commander.example/callbacks/review-ready", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Task-Timestamp": timestamp,
        "X-Task-Signature": "sha256=" + signature }, body,
    }), env, { waitUntil: (promise) => effects.push(promise) });
  }
  async function tick() {
    assert.notEqual(alarmAt, undefined, "no wakeup is scheduled");
    now = Math.max(now, alarmAt);
    alarmAt = undefined;
    await store.alarm();
  }

  async function bridge(path, payload, options = {}) {
    const timestamp = options.timestamp ?? String(Math.floor(now / 1000));
    let bytes, contentType;
    if (payload instanceof FormData) {
      const encoded = new Request("https://fixture.invalid", { method: "POST", body: payload });
      bytes = new Uint8Array(await encoded.arrayBuffer());
      contentType = encoded.headers.get("Content-Type");
    } else {
      bytes = new TextEncoder().encode(JSON.stringify(payload));
      contentType = "application/json";
    }
    const signature = createHmac("sha256", options.secret ?? env.LOCAL_IMAGE_SECRET ?? "unconfigured")
      .update(timestamp + "." + (options.signedPath ?? path) + ".").update(bytes).digest("hex");
    if (options.tamper) bytes = new TextEncoder().encode("{}");
    return worker.fetch(new Request("https://commander.example" + path, {
      method: "POST", body: bytes, headers: {
        "Content-Type": contentType, "X-Bridge-Timestamp": timestamp,
        "X-Bridge-Signature": "sha256=" + signature, ...options.headers,
      },
    }), env, { waitUntil: (promise) => effects.push(promise) });
  }

  function imageResult(task, options = {}) {
    const form = new FormData();
    const metadata = { agent_id: "home-pc", task_id: task.task_id, lease_token: task.lease_token,
      status: options.status ?? "completed", ...options.metadata };
    form.set("metadata", JSON.stringify(metadata));
    if (metadata.status === "completed") {
      const bytes = options.bytes ?? Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/gT8AAAAASUVORK5CYII=", "base64");
      form.set("image", new Blob([bytes], { type: options.type ?? "image/png" }), "image.png");
    }
    return bridge("/bridge/images/result", form, options);
  }

  return {
    db, task, run, chat, seedTask, sendText, sendMedia, callback, report, reportUsage, authorizeAutomation, authorizeProject, completed, reviewReady, tick,
    get store() { return store; },
    dispatches, dispatchPaths, lookups, messages, modelRequests, healthRequests, mediaRequests, mediaDownloads,
    edits, photos, progressEdits, bridge, imageResult,
    image: () => db.prepare("SELECT * FROM image_tasks ORDER BY created_at, rowid LIMIT 1").get(),
    images: () => db.prepare("SELECT * FROM image_tasks ORDER BY created_at, rowid").all(),
    advance: (ms) => { now += ms; },
    finishEffects: () => Promise.all(effects.splice(0)),
    restart: () => { store = new TaskStore({ storage }, env); },
    hasAlarm: () => alarmAt !== undefined,
  };
}

function modelContent(content, finishReason = "stop") {
  return Response.json({ choices: [{ finish_reason: finishReason, message: { content } }] });
}

function modelReply(reply, proposal = null) {
  return modelContent(JSON.stringify({ reply, proposal }));
}

const racingDraft = {
  summary: "赛车改成暗黑风",
  prompt: "将 games/racing.html 改成暗黑风，保留现有赛车玩法。",
};

test("phase 1 admitted tasks dispatch once across restarts and legacy updates are deduplicated", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await Promise.all([f.sendText("旧消息"), f.sendText("旧消息")]);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS total FROM tasks").get().total, 1);
  assert.equal(f.dispatches.length, 0);

  f.restart();
  await f.tick();
  assert.deepEqual(f.dispatches, [{ ref: "main", inputs: {
    prompt: "修改首页", task_id: f.task().task_id, model_id: "deepseek",
  } }]);
  assert.equal(f.task().run_id, runId);
  assert.equal(f.task().prompt, null);
  await f.sendText("旧消息");
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.modelRequests.length, 0);
});

test("high-impact patch waits for one Telegram approval and final publisher receipt", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  assert.equal((await f.reviewReady()).status, 200);
  const review = f.db.prepare("SELECT * FROM site_reviews WHERE task_id=?").get(f.task().task_id);
  assert.equal(review.state, "pending");
  assert.ok(review.message_id > 0);
  assert.match(f.messages[0].text, /补丁预览：[\s\S]*\+新内容/);
  assert.deepEqual(await (await f.reviewReady()).json(), { ok: true, duplicate: true });
  assert.equal(f.messages.length, 1);

  // The generator's own success event is deliberately silent while approval is pending.
  await f.completed("success");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM runs").get().n, 1);
  assert.equal(f.db.prepare("SELECT notify_state FROM runs").get().notify_state, "sent");
  assert.equal(f.messages.filter((message) => message.text.includes("代码已推送")).length, 0);

  const button = { id: review.review_id, messageId: review.message_id };
  await f.callback("review_confirm", button, 201);
  await f.callback("review_confirm", button, 202);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "dispatching");
  await f.tick();
  assert.equal(f.dispatchPaths.filter((path) => path.includes("publish-evolve.yml")).length, 1);
  assert.equal(f.db.prepare("SELECT publish_run_id FROM site_reviews WHERE task_id=?").get(review.task_id).publish_run_id,
    publishRunId);
  assert.ok(f.edits.some((edit) => edit.message_id === review.message_id));

  // GitHub's completion event can beat the signed result callback; the grace window merges them.
  await f.completed("success", { workflowPath: ".github/workflows/publish-evolve.yml", resultRunId: publishRunId });
  await f.report(true, { resultRunId: publishRunId });
  await f.completed("success", { workflowPath: ".github/workflows/publish-evolve.yml", resultRunId: publishRunId });
  for (let attempt = 0; attempt < 5 && f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state !== "published"; attempt++) {
    await f.tick();
  }
  const finalReceipts = f.messages.filter((message) => message.text.includes("补丁已审核并推送"));
  assert.equal(finalReceipts.length, 1);
  assert.match(finalReceipts[0].text, /代码已推送|补丁已审核并推送/);
  assert.ok(finalReceipts[0].text.includes(commit.slice(0, 12)));
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "published");
});

test("cancelling a pending review invalidates its button without dispatching publisher", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.reviewReady();
  const review = f.db.prepare("SELECT * FROM site_reviews WHERE task_id=?").get(f.task().task_id);
  await f.callback("review_cancel", { id: review.review_id, messageId: review.message_id }, 301);
  await f.finishEffects();
  await f.callback("review_confirm", { id: review.review_id, messageId: review.message_id }, 302);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "cancelled");
  assert.equal(f.dispatchPaths.filter((path) => path.includes("publish-evolve.yml")).length, 0);
});

test("an ambiguous publisher dispatch is reconciled by exact run name without reposting", async (t) => {
  const f = fixture(t, {
    dispatch: ({ url }) => {
      if (url.pathname.includes("publish-evolve.yml")) throw new TypeError("simulated dispatch timeout");
      return Response.json({ workflow_run_id: runId });
    },
  });
  await f.seedTask();
  await f.tick();
  await f.reviewReady();
  const review = f.db.prepare("SELECT * FROM site_reviews WHERE task_id=?").get(f.task().task_id);
  await f.callback("review_confirm", { id: review.review_id, messageId: review.message_id }, 351);
  await f.finishEffects();
  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "checking");
  await f.tick();
  assert.equal(f.db.prepare("SELECT publish_run_id FROM site_reviews WHERE task_id=?").get(review.task_id).publish_run_id,
    publishRunId);
  assert.equal(f.dispatchPaths.filter((path) => path.includes("publish-evolve.yml")).length, 1);
  assert.ok(f.lookups.some((url) => url.pathname.includes("publish-evolve.yml/runs")));
});

test("a failed publisher workflow produces one final Telegram receipt with its run link", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.reviewReady();
  const review = f.db.prepare("SELECT * FROM site_reviews WHERE task_id=?").get(f.task().task_id);
  await f.callback("review_confirm", { id: review.review_id, messageId: review.message_id }, 371);
  await f.finishEffects();
  await f.tick();
  await f.completed("failure", { workflowPath: ".github/workflows/publish-evolve.yml", resultRunId: publishRunId });
  await f.completed("failure", { workflowPath: ".github/workflows/publish-evolve.yml", resultRunId: publishRunId });
  await f.tick();
  const receipts = f.messages.filter((message) => message.text.includes("已审核补丁的发布任务失败"));
  assert.equal(receipts.length, 1);
  assert.ok(receipts[0].text.includes("actions/runs/" + publishRunId));
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "failed");
});

test("an expired review removes its buttons and cannot start the publisher", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.reviewReady();
  const review = f.db.prepare("SELECT * FROM site_reviews WHERE task_id=?").get(f.task().task_id);
  f.advance(12 * 60 * 60 * 1000 + 1);
  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(review.task_id).state, "expired");
  assert.ok(f.edits.some((edit) => edit.message_id === review.message_id));
  await f.callback("review_confirm", { id: review.review_id, messageId: review.message_id }, 401);
  await f.finishEffects();
  assert.equal(f.dispatchPaths.filter((path) => path.includes("publish-evolve.yml")).length, 0);
});

test("review callback rejects an invalid signature and out-of-scope file paths", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  const invalidSignature = await f.reviewReady({}, "wrong-key");
  assert.equal(invalidSignature.status, 401);
  const invalidPath = await f.reviewReady({ artifact_id: 7890124, summary: "bad path",
    files: ["../commander-worker/src/index.mjs"] });
  assert.equal(invalidPath.status, 400);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM site_reviews").get().n, 0);
});

test("signed result is stored silently and duplicate completion sends one receipt", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();

  assert.equal((await f.report(true, { secret: "wrong" })).status, 401);
  assert.equal((await f.report(true, { timestamp: "1000000000" })).status, 401);
  assert.equal((await f.completed("success", { secret: "wrong" })).status, 401);
  assert.deepEqual(await (await f.completed("success", { repo: "other/repo" })).json(),
    { ok: true, ignored: true });
  assert.equal((await f.report()).status, 200);
  assert.equal(f.run().changed, 1);
  assert.equal(f.messages.length, 0);

  await Promise.all([f.completed("success"), f.completed("success")]);
  await f.tick();
  assert.equal(f.run().notify_state, "sent");
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].chat_id, chatId);
  assert.match(f.messages[0].text, /代码已推送，通常约 20–30 秒生效/);
  assert.ok(f.messages[0].text.includes("已更新首页配色"));
  assert.ok(f.messages[0].text.includes("https://xingxi.ggff.net/"));
  assert.ok(f.messages[0].text.includes(commit.slice(0, 12)));

  await f.completed("success");
  await f.report();
  assert.equal(f.messages.length, 1);
  assert.equal(f.hasAlarm(), false);
});

test("completion can arrive before a no-change result", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.completed("success");
  await f.report(false);
  assert.equal(f.messages.length, 0);
  await f.tick();
  assert.match(f.messages[0].text, /本次无改动/);
});

test("success with a missing report uses the run link and does not claim a push", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.completed("success");
  await f.tick();
  assert.match(f.messages[0].text, /摘要暂不可用/);
  assert.match(f.messages[0].text, /actions\/runs\/45678901/);
  assert.doesNotMatch(f.messages[0].text, /代码已推送/);
});

test("failure and cancellation are reported separately for later run attempts", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.completed("failure");
  await f.tick();
  await f.completed("cancelled", { attempt: 2 });
  await f.tick();
  await f.completed("failure");
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[0].text, /失败/);
  assert.match(f.messages[1].text, /已取消/);
  assert.ok(f.messages.every((message) => message.text.includes("/actions/runs/" + runId)));
});

test("a timed-out dispatch reconciles by run name without issuing another POST", async (t) => {
  const f = fixture(t, { dispatch: () => { throw new Error("simulated timeout"); } });
  await f.seedTask();
  await f.tick();
  assert.equal(f.task().dispatch_state, "checking");
  await f.sendText("旧消息");
  f.restart();
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.task().run_id, runId);
  assert.equal(f.task().dispatch_state, "dispatched");
});

test("an official webhook can bind the run while dispatch reconciliation is pending", async (t) => {
  const f = fixture(t, { dispatch: () => new Response(null, { status: 204 }) });
  await f.seedTask();
  await f.tick();
  await f.completed("cancelled");
  await f.tick();
  assert.equal(f.task().run_id, runId);
  assert.equal(f.lookups.length, 0);
  assert.equal(f.messages.length, 1);
});

test("a Telegram timeout is recorded without resending an ambiguous notification", async (t) => {
  const f = fixture(t, { telegram: () => { throw new Error("simulated timeout"); } });
  await f.seedTask();
  await f.tick();
  await f.completed("failure");
  await f.tick();
  await f.completed("failure");
  assert.equal(f.messages.length, 1);
  assert.equal(f.run().notify_state, "uncertain");
  assert.equal(f.hasAlarm(), false);
});

test("ordinary chat replies once and never dispatches, even when Telegram redelivers", async (t) => {
  const f = fixture(t);
  assert.equal((await f.sendText("几点了", 100, chatId, "invalid")).status, 401);
  assert.deepEqual(await (await f.sendText("几点了", 100, chatId + 1)).json(), { ok: true, ignored: true });
  const deliveries = await Promise.all([f.sendText("几点了"), f.sendText("几点了")]);
  assert.deepEqual(deliveries.map((response) => response.status), [200, 200]);
  assert.equal(f.modelRequests.length, 0);
  f.restart();
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 1);
  assert.equal(f.modelRequests[0].url.href, "https://api.deepseek.com/v1/chat/completions");
  assert.equal(f.modelRequests[0].body.model, "deepseek-flash");
  assert.deepEqual(f.modelRequests[0].body.response_format, { type: "json_object" });
  assert.match(f.modelRequests[0].body.messages[0].content, /currentTimeBeijing/);
  const input = JSON.parse(f.modelRequests[0].body.messages.at(-1).content);
  assert.equal(input.message, "几点了");
  assert.ok(input.currentTimeBeijing);
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].reply_markup, undefined);
  assert.deepEqual(JSON.parse(f.chat().history), [{ user: "几点了", assistant: "这是普通回复。" }]);
  await f.sendText("几点了");
  assert.equal(f.hasAlarm(), false);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("Telegram images survive queue restart, use one vision request, and never persist image bytes", async (t) => {
  for (const sample of [
    { name: "photo without caption", message: inboundPhoto(), fileId: "photo-main", mimeType: "image/jpeg" },
    { name: "photo caption", message: inboundPhoto("帮我看看图中的按钮"), fileId: "photo-main",
      mimeType: "image/jpeg", text: "帮我看看图中的按钮" },
    { name: "PNG file", message: { document: { file_id: "document-png", mime_type: "image/png",
      file_size: inboundPng.length, file_name: "screen.png" }, caption: "解释截图" },
      fileId: "document-png", mimeType: "image/png", text: "解释截图" },
    { name: "reply to photo", message: { text: "这张图里的文字是什么？", reply_to_message: inboundPhoto() },
      fileId: "photo-main", mimeType: "image/jpeg", text: "这张图里的文字是什么？" },
  ]) {
    await t.test(sample.name, async (t) => {
      const f = fixture(t, { initialModel: "sol", responses: () => visionReply() });
      const response = await f.sendMedia(sample.message, 7_001);
      assert.equal(response.status, 200);
      const queued = f.db.prepare("SELECT image FROM telegram_updates WHERE update_id=?").get(7_001);
      assert.equal(JSON.parse(queued.image).fileId, sample.fileId);
      assert.doesNotMatch(queued.image, /data:image|base64|fixture-telegram|\/file\//);
      assert.equal(f.modelRequests.length, 0);
      await f.sendMedia(sample.message, 7_001);
      f.restart();
      await f.tick();
      await f.tick();

      assert.equal(f.mediaRequests.length, 1);
      assert.equal(f.mediaRequests[0].payload.file_id, sample.fileId);
      assert.equal(f.mediaDownloads.length, 1);
      assert.equal(f.modelRequests.length, 1);
      const request = f.modelRequests[0].body;
      const content = request.input.at(-1).content;
      assert.ok(Array.isArray(content));
      const text = JSON.parse(content.find(({ type }) => type === "input_text").text);
      if (sample.text) assert.equal(text.message, sample.text);
      else assert.match(text.message, /图片/);
      const image = content.find(({ type }) => type === "input_image");
      assert.ok(image.image_url.startsWith("data:" + sample.mimeType + ";base64,"));
      const bytes = sample.mimeType === "image/png" ? inboundPng : inboundJpeg;
      assert.equal(image.image_url.split(",")[1], bytes.toString("base64"));
      assert.doesNotMatch(JSON.stringify(request), /fixture-telegram|photo-main|document-png|api\.telegram\.org/);
      assert.equal(f.messages.length, 1);
      assert.match(f.messages[0].text, /测试图片/);
      const stored = JSON.stringify({ updates: f.db.prepare("SELECT * FROM telegram_updates").all(), chat: f.chat() });
      assert.doesNotMatch(stored, /data:image|base64|fixture-telegram/);
      assert.ok(!stored.includes(bytes.toString("base64")), "binary data must remain request-local");
      assert.equal(f.db.prepare("SELECT image FROM telegram_updates WHERE update_id=?").get(7_001).image, null);
      assert.equal(f.dispatches.length, 0);

      f.restart();
      await f.sendMedia(sample.message, 7_001);
      assert.equal(f.hasAlarm(), false);
      assert.equal(f.modelRequests.length, 1, "duplicate deliveries cannot create another paid request");
    });
  }
});

test("an image without a caption cannot create a proposal even when the model returns one", async (t) => {
  const f = fixture(t, { initialModel: "sol", responses: () => visionReply("识别完成。", racingDraft) });
  await f.sendMedia(inboundPhoto(), 7_101);
  await f.tick();
  await f.tick();
  assert.equal(f.chat().proposal, null);
  assert.equal(f.messages[0].reply_markup, undefined);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("image captions beginning with commands remain image questions and do not execute commands", async (t) => {
  for (const caption of ["/push", "/draw 图里的猫"]) {
    await t.test(caption, async (t) => {
      let requests = 0;
      const f = fixture(t, { initialModel: "sol", responses: () => requests++ === 0
        ? visionReply("已整理网站提案。", racingDraft) : visionReply("仅分析这张图片。") });
      await f.sendText("把赛车改成暗黑风", 7_201);
      await f.tick();
      await f.tick();
      const old = JSON.parse(f.chat().proposal);
      assert.ok(old.messageId);
      await f.sendMedia(inboundPhoto(caption), 7_202);
      await f.finishEffects();
      await f.tick();
      await f.tick();
      const content = f.modelRequests.at(-1).body.input.at(-1).content;
      assert.equal(JSON.parse(content.find(({ type }) => type === "input_text").text).message, caption);
      assert.equal(f.modelRequests.length, 2);
      assert.equal(f.task(), undefined, "a /push caption cannot confirm a stored proposal");
      assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM image_tasks").get().count, 0,
        "a /draw caption cannot enqueue local image generation");
      assert.equal(f.dispatches.length, 0);
    });
  }
});

test("text control commands replying to a photo still clear history or switch models without downloading it", async (t) => {
  for (const command of ["/clear", "/model astra"]) {
    await t.test(command, async (t) => {
      const f = fixture(t, { initialModel: "sol", responses: () => visionReply("先前的文本回复。") });
      await f.sendText("先前的问题", 7_251);
      await f.tick();
      await f.tick();
      assert.equal(JSON.parse(f.chat().history).length, 1);
      const acknowledgement = await (await f.sendMedia({ text: command, reply_to_message: inboundPhoto() }, 7_252)).json();
      if (command === "/clear") {
        assert.match(acknowledgement.text, /已清空/);
        assert.deepEqual(JSON.parse(f.chat().history), []);
      } else {
        assert.match(acknowledgement.text, /已切换聊天模型/);
        assert.equal(f.db.prepare("SELECT model_id FROM chat_model_settings WHERE chat_id=?").get(chatId).model_id, "astra");
      }
      assert.equal(f.mediaRequests.length, 0);
      assert.equal(f.mediaDownloads.length, 0);
      assert.equal(f.modelRequests.length, 1);
      assert.equal(f.hasAlarm(), false);
    });
  }
});

test("image validation, download, model support, and provider failures return visible safe Chinese errors", async (t) => {
  const cases = [
    { name: "unsupported document", message: { document: { file_id: "document-pdf", mime_type: "application/pdf" } },
      expected: /支持|图片/, modelCalls: 0 },
    { name: "oversized metadata", message: { photo: [{ file_id: "huge-photo", width: 640, height: 480,
      file_size: 4 * 1024 * 1024 + 1 }] }, expected: /4|压缩|过大/, modelCalls: 0 },
    { name: "getFile failure", options: { getFile: () => Response.json({ ok: false, description: "fixture-private-upstream" }) },
      expected: /图片.*失败|读取.*失败/, modelCalls: 0 },
    { name: "invalid image bytes", options: { downloadImage: () => new Response("not-an-image", {
      headers: { "Content-Type": "image/jpeg" },
    }) }, expected: /图片.*格式|文件.*类型|无效/, modelCalls: 0 },
    { name: "oversized download", options: { downloadImage: () => new Response(inboundJpeg, {
      headers: { "Content-Type": "image/jpeg", "Content-Length": String(4 * 1024 * 1024 + 1) },
    }) }, expected: /4|压缩|过大/, modelCalls: 0 },
    { name: "download timeout", options: { downloadImage: () => { throw new DOMException("fixture-private-timeout", "TimeoutError"); } },
      expected: /超时/, modelCalls: 0 },
    { name: "unsupported model", options: { initialModel: "deepseek" }, expected: /不支持|切换|识图/, modelCalls: 0 },
    { name: "provider rejects image", options: { responses: () => new Response("fixture-private-upstream", { status: 400 }) },
      expected: /图片|识图/, modelCalls: 1 },
    { name: "provider timeout", options: { responses: () => { throw new DOMException("fixture-private-timeout", "TimeoutError"); } },
      expected: /超时/, modelCalls: 1 },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const f = fixture(t, { initialModel: "sol", ...scenario.options });
      const acknowledgement = await (await f.sendMedia(scenario.message ?? inboundPhoto("解释这张图"), 7_301)).json();
      if (f.hasAlarm()) {
        await f.tick();
        await f.tick();
      }
      const message = f.messages.at(-1)?.text ?? acknowledgement.text;
      assert.match(message, /[\u4e00-\u9fff]/);
      assert.match(message, scenario.expected);
      assert.doesNotMatch(message, /fixture-private|fixture-telegram|data:image|base64/);
      assert.equal(f.modelRequests.length, scenario.modelCalls);
      assert.equal(f.dispatches.length, 0);
      assert.equal(f.chat().proposal, null);
      assert.equal(f.db.prepare("SELECT image FROM telegram_updates WHERE update_id=?").get(7_301).image, null);
      await f.sendMedia(scenario.message ?? inboundPhoto("解释这张图"), 7_301);
      assert.equal(f.modelRequests.length, scenario.modelCalls);
      assert.equal(f.hasAlarm(), false, "redelivery must not retry failed image work");
    });
  }
});

test("image rejection logs safe upstream identifiers and still sends the fixed error reply once", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (event) => logs.push(event));
  const f = fixture(t, { initialModel: "sol", responses: () => Response.json({ error: {
    code: "invalid_image_url", param: "input[0].content[1].image_url",
    message: "Invalid image URL; fixture-telegram private-upstream-value data:image/png;base64,cHJpdmF0ZQ==",
  } }, { status: 400 }) });
  await f.sendMedia(inboundPhoto("看看这张图"), 7_351);
  await f.tick();
  await f.tick();
  const event = logs.find((entry) => entry.event === "model_reply_failed");
  assert.equal(event.update_id, 7_351);
  assert.equal(event.issue, "image_rejected");
  assert.equal(event.upstream_error_code, "invalid_image_url");
  assert.equal(event.upstream_error_param, "input[n].content[n].image_url");
  assert.equal(event.upstream_error_category, "invalid_image_data");
  assert.equal(event.upstream_error_body, "json");
  assert.equal(event.upstream_error_message, "Invalid image URL; [redacted] [redacted] [redacted]");
  assert.match(f.messages.at(-1).text, /未接受这张图片/);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-telegram|private-upstream-value|data:image|cHJpdmF0ZQ/);
  assert.doesNotMatch(JSON.stringify(f.messages), /invalid_image_url|input\[n\]|private-upstream-value/);
  assert.equal(f.modelRequests.length, 1);
  await f.sendMedia(inboundPhoto("看看这张图"), 7_351);
  assert.equal(f.modelRequests.length, 1);
});

test("a provider image pause explains temporary unavailability without asking for repeated image uploads", async (t) => {
  const logs = [];
  t.mock.method(console, "warn", (event) => logs.push(event));
  const f = fixture(t, { initialModel: "sol", responses: () => Response.json({ error: {
    code: "invalid_request_error", message: "今天暂时不能发图片哦，换成文字描述再发一次就行～",
  } }, { status: 400 }) });
  await f.sendMedia(inboundPhoto("看看这张图"), 7_352);
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 1);
  const event = logs.find((entry) => entry.event === "model_reply_failed");
  assert.equal(event.issue, "image_rejected");
  assert.equal(event.upstream_error_category, "image_input_temporarily_unavailable");
  assert.match(event.upstream_error_message, /image input temporarily unavailable/);
  assert.match(f.messages.at(-1).text, /暂时不接收图片.*文字描述/);
  assert.doesNotMatch(f.messages.at(-1).text, /换一张|其它模型|invalid_request_error|image_input_temporarily_unavailable/);
  assert.equal(f.messages.filter((message) => message.text?.includes("暂时不接收图片")).length, 1);
});

test("clearing, switching models, or sending newer text during image download prevents a stale paid request", async (t) => {
  for (const action of ["/clear", "/model astra", "先回答这条新问题"]) {
    await t.test(action, async (t) => {
      const downloadStarted = Promise.withResolvers();
      const downloadFinished = Promise.withResolvers();
      const f = fixture(t, { initialModel: "sol", downloadImage: async () => {
        downloadStarted.resolve();
        await downloadFinished.promise;
        return new Response(inboundJpeg, { headers: { "Content-Type": "image/jpeg" } });
      }, responses: () => visionReply("这是新的文本回复。") });
      await f.sendMedia(inboundPhoto("解释旧图片"), 7_401);
      const processing = f.tick();
      await downloadStarted.promise;
      await f.sendText(action, 7_402);
      downloadFinished.resolve();
      await processing;
      assert.equal(f.modelRequests.length, 0, "a stale download must be discarded before model billing");
      assert.equal(f.messages.length, 0);
      assert.equal(f.db.prepare("SELECT image FROM telegram_updates WHERE update_id=?").get(7_401).image, null);
      if (!action.startsWith("/")) {
        await f.tick();
        await f.tick();
        assert.equal(f.modelRequests.length, 1);
        assert.equal(typeof f.modelRequests[0].body.input.at(-1).content, "string");
        assert.match(f.messages.at(-1).text, /新的文本回复/);
      }
      assert.equal(f.chat().proposal, null);
    });
  }
});

test("newer text advances immediately past an image that became stale while still queued", async (t) => {
  const f = fixture(t, { initialModel: "sol", responses: () => visionReply("这是新的文本回复。") });
  const queuedAt = Date.now();
  await f.sendMedia(inboundPhoto("旧图片问题"), 7_451);
  await f.sendText("请先回答这条新问题", 7_452);
  await f.tick();
  const stale = f.db.prepare("SELECT state,image,due_at FROM telegram_updates WHERE update_id=?").get(7_451);
  assert.equal(stale.state, "stale");
  assert.equal(stale.image, null);
  assert.equal(stale.due_at, null);
  assert.equal(f.mediaRequests.length, 0);
  assert.equal(f.mediaDownloads.length, 0);
  assert.equal(f.modelRequests.length, 0);
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 1);
  assert.equal(typeof f.modelRequests[0].body.input.at(-1).content, "string");
  assert.match(f.messages.at(-1).text, /新的文本回复/);
  assert.ok(Date.now() - queuedAt < 1000, "the new question must not wait for an unused model timeout");
});

test("an image request interrupted after billing is not billed again after restart or revived by its late reply", async (t) => {
  const requestStarted = Promise.withResolvers();
  const requestFinished = Promise.withResolvers();
  const f = fixture(t, { initialModel: "sol", responses: () => {
    requestStarted.resolve();
    return requestFinished.promise;
  } });
  await f.sendMedia(inboundPhoto("解释图片"), 7_501);
  const processing = f.tick();
  await requestStarted.promise;
  assert.equal(f.modelRequests.length, 1);
  f.restart();
  await f.tick();
  await f.tick();
  assert.match(f.messages.at(-1).text, /图片.*中断|识别.*中断/);
  requestFinished.resolve(visionReply("这是一条迟到的识图回复。"));
  await processing;
  assert.equal(f.modelRequests.length, 1);
  assert.equal(f.messages.length, 1);
  assert.doesNotMatch(f.messages[0].text, /迟到/);
  assert.equal(f.db.prepare("SELECT image FROM telegram_updates WHERE update_id=?").get(7_501).image, null);
  await f.sendMedia(inboundPhoto("解释图片"), 7_501);
  assert.equal(f.hasAlarm(), false);
  assert.equal(f.modelRequests.length, 1);
});

test("each model request sees confirmed plans, reminders, and results refreshed from its own chat", async (t) => {
  const now = 1_800_000_000_000;
  const rawPlan = automationProposal(now, { frequency: "daily", max_runs: 2 });
  const rawReminder = { tool: "reminder_create", summary: "提交资料提醒", input: {
    due_at: new Date(now + 60 * 60_000).toISOString(), message: "提交资料",
  } };
  const f = fixture(t, { model: (body) => {
    const { message } = JSON.parse(body.messages.at(-1).content);
    if (message === "安排网站任务") return modelReply("请确认这项网站计划。", rawPlan);
    if (message === "安排提交资料提醒") return modelReply("请确认这项提醒。", rawReminder);
    return modelReply("我会根据当前保存的任务状态回答。");
  } });
  await f.sendText("安排网站任务", 6_001);
  await f.tick();
  await f.tick();
  await f.callback("confirm", JSON.parse(f.chat().proposal), 6_002);
  await f.finishEffects();
  const savedPlan = f.db.prepare("SELECT automation_id FROM automations").get();
  assert.match((await (await f.sendText("/pauseautomation " + savedPlan.automation_id, 6_003)).json()).text, /已暂停/);

  await f.sendText("安排提交资料提醒", 6_004);
  await f.tick();
  await f.tick();
  await f.callback("confirm", JSON.parse(f.chat().proposal), 6_005);
  await f.finishEffects();
  const savedReminder = f.db.prepare("SELECT reminder_id FROM reminders").get();

  const foreignPlan = normalizeToolProposal({ ...rawPlan, summary: "另一个聊天的任务" }, now);
  assert.ok(f.store.createAutomation(6_006, chatId + 1, {
    ...foreignPlan, id: crypto.randomUUID(), modelId: "deepseek",
  }));
  assert.ok(f.store.createReminder(6_007, chatId + 1, {
    id: crypto.randomUUID(), input: { dueAt: now + 60 * 60_000, message: "另一个聊天的提醒" },
  }));

  await f.seedTask(6_008);
  await f.tick();
  await f.report(true);
  await f.completed("success");
  await f.tick();
  const completedTaskId = f.task().task_id;
  const dispatchCount = f.dispatches.length;
  await f.sendText("刚才的计划保存了吗，网站任务结果怎样？", 6_009);
  await f.tick();
  await f.tick();
  const context = JSON.parse(f.modelRequests.at(-1).body.messages.at(-1).content).systemContext;
  assert.equal(context.selectedModel.id, "deepseek");
  assert.deepEqual(context.counts.automations, { active: 0, paused: 1, available: 4 });
  assert.deepEqual(context.counts.reminders, { pending: 1, available: 19 });
  assert.equal(context.automations.active[0].id, savedPlan.automation_id);
  assert.equal(context.automations.active[0].state, "paused");
  assert.equal(context.reminders.pending[0].id, savedReminder.reminder_id);
  assert.equal(context.reminders.pending[0].message, "提交资料");
  const task = context.siteTasks.find(({ id }) => id === completedTaskId);
  assert.equal(task.conclusion, "success");
  assert.equal(task.summary, "已更新首页配色");
  assert.doesNotMatch(JSON.stringify(context), /另一个聊天|fixture-|lease_token/);
  assert.equal(f.dispatches.length, dispatchCount, "context gathering must not dispatch another task");
  assert.equal(f.healthRequests.length, 0, "context gathering must not fetch site content");

  await f.sendText("/cancelreminder " + savedReminder.reminder_id, 6_010);
  await f.sendText("/deleteautomation " + savedPlan.automation_id, 6_011);
  await f.sendText("现在还剩多少任务名额？", 6_012);
  await f.tick();
  await f.tick();
  const refreshed = JSON.parse(f.modelRequests.at(-1).body.messages.at(-1).content).systemContext;
  assert.deepEqual(refreshed.counts.automations, { active: 0, paused: 0, available: 5 });
  assert.deepEqual(refreshed.counts.reminders, { pending: 0, available: 20 });
  assert.equal(refreshed.automations.active.length, 0);
  assert.equal(refreshed.reminders.pending.length, 0);
});

test("multi-turn schedule details remain in model context and still require explicit proposal approval", async (t) => {
  const now = 1_800_000_000_000;
  const firstText = "每天更新赛车操作提示，共运行两次";
  const latestText = "首次安排在十分钟后的北京时间";
  let turns = 0;
  const f = fixture(t, { model: () => turns++ === 0
    ? modelReply("首次要安排在什么时间？")
    : modelReply("我已结合前面的内容整理计划，请检查后确认。",
      automationProposal(now, { frequency: "daily", max_runs: 2 })) });
  await f.sendText(firstText, 6_101);
  await f.tick();
  await f.tick();
  assert.equal(f.chat().proposal, null);
  await f.sendText(latestText, 6_102);
  await f.tick();
  await f.tick();
  const request = f.modelRequests.at(-1).body;
  assert.ok(request.messages.some(({ role, content }) => role === "user" && content === firstText));
  assert.ok(request.messages.some(({ role, content }) => role === "assistant" && /首次要安排/.test(content)));
  const input = JSON.parse(request.messages.at(-1).content);
  assert.equal(input.message, latestText);
  assert.equal(input.systemContext.counts.automations.available, 5);
  const pending = JSON.parse(f.chat().proposal);
  assert.equal(pending.input.frequency, "daily");
  assert.equal(pending.input.maxRuns, 2);
  assert.equal(pending.input.firstAt, now + 10 * 60_000);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.messages.at(-1).reply_markup.inline_keyboard[0][0].callback_data, "confirm:" + pending.id);

  await f.callback("confirm", pending, 6_103);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 1);
  assert.equal(f.dispatches.length, 0, "approval saves the schedule without running it early");
});

test("model context keeps pending patch review visible after the generator reports success", async (t) => {
  const f = fixture(t);
  await f.seedTask(6_151);
  await f.tick();
  await f.reviewReady();
  await f.completed("success");
  await f.sendText("刚才的网站修改发布了吗？", 6_152);
  await f.tick();
  await f.tick();
  const context = JSON.parse(f.modelRequests.at(-1).body.messages.at(-1).content).systemContext;
  const task = context.siteTasks.find(({ id }) => id === f.task().task_id);
  assert.equal(task.reviewState, "pending");
  assert.equal(task.conclusion, null, "generator success must not be exposed as a publication result");
  assert.equal(task.sourceConclusion, "success");
  assert.equal(task.summary, "首页和公共样式调整");
  assert.equal(f.db.prepare("SELECT state FROM site_reviews").get().state, "pending");
  assert.equal(f.dispatchPaths.filter((path) => path.includes("publish-evolve.yml")).length, 0,
    "reading context cannot authorize a pending publication");
});

test("model context distinguishes successful no-change tasks from published changes", async (t) => {
  const f = fixture(t);
  await f.seedTask(6_161);
  await f.tick();
  await f.report(false);
  await f.completed("success");
  await f.tick();
  await f.sendText("刚才的任务改动了文件吗？", 6_162);
  await f.tick();
  await f.tick();
  const context = JSON.parse(f.modelRequests.at(-1).body.messages.at(-1).content).systemContext;
  const task = context.siteTasks.find(({ id }) => id === f.task().task_id);
  assert.equal(task.conclusion, "success");
  assert.equal(task.changed, false);
  assert.equal(task.reviewState, null);
  assert.equal(f.dispatches.length, 1);
});

test("natural-language confirmation can present a fresh draft but cannot execute or reuse an old button", async (t) => {
  const rawPlan = automationProposal(1_800_000_000_000);
  const f = fixture(t, { model: () => modelReply("请点这条新提案的确认按钮保存计划。", rawPlan) });
  await f.sendText("帮我安排一次网站任务", 6_201);
  await f.tick();
  await f.tick();
  const old = JSON.parse(f.chat().proposal);
  await f.sendText("确认", 6_202);
  await f.finishEffects();
  await f.tick();
  await f.tick();
  const input = JSON.parse(f.modelRequests.at(-1).body.messages.at(-1).content);
  assert.equal(input.message, "确认");
  assert.equal(input.previousDraft.tool, "site_automation");
  assert.equal(input.previousDraft.input.prompt, rawPlan.input.prompt);
  const current = JSON.parse(f.chat().proposal);
  assert.notEqual(current.id, old.id);
  assert.notEqual(current.messageId, old.messageId);
  assert.equal(f.messages.at(-1).reply_markup.inline_keyboard[0][0].callback_data, "confirm:" + current.id);
  assert.match((await (await f.callback("confirm", old, 6_203)).json()).text, /已失效/);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);
  assert.equal(f.dispatches.length, 0);

  await f.callback("confirm", current, 6_204);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 1);
  assert.equal(f.dispatches.length, 0);
});

test("menu commands return locally even without a model key", async (t) => {
  const f = fixture(t, { env: { DEEPSEEK_API_KEY: undefined } });
  const clicks = await Promise.all([f.sendText("/help", 100), f.sendText("/help", 101)]);
  const [firstHelp, secondHelp] = await Promise.all(clicks.map((response) => response.json()));
  assert.deepEqual(firstHelp, secondHelp);
  assert.equal(firstHelp.method, "sendMessage");
  assert.match(firstHelp.text, /确认推送修改/);
  assert.match(firstHelp.text, /\/status/);
  assert.match(firstHelp.text, /\/clear/);
  assert.deepEqual(await (await f.sendText("/help", 100)).json(), { ok: true });
  assert.match((await (await f.sendText("/status", 102)).json()).text, /当前没有正在执行的任务/);
  assert.match((await (await f.sendText("/clear", 103)).json()).text, /已清空对话历史/);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.hasAlarm(), false);
});

test("/tasks and /task provide a private, model-free cross-tool task center", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  const id = f.task().task_id;
  const list = await (await f.sendText("/tasks", 900)).json();
  assert.equal(list.method, "sendMessage");
  assert.match(list.text, /最近任务/);
  assert.match(list.text, new RegExp(id));
  assert.match(list.text, /网站 · 已入队/);

  const details = await (await f.sendText("/task " + id, 901)).json();
  assert.match(details.text, new RegExp("网站任务 " + id));
  assert.match(details.text, /deepseek-flash/);
  assert.match(details.text, /等待回执/);
  assert.match(f.store.taskDetails(chatId + 1, id), /不属于当前聊天/);
  assert.match((await (await f.sendText("/task invalid", 902)).json()).text, /ID 格式无效/);
  assert.equal(f.modelRequests.length, 0);
});

test("task center reports terminal patch-review state instead of stale dispatch state", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  await f.reviewReady();
  const id = f.task().task_id;
  f.db.prepare("UPDATE site_reviews SET state = 'cancelled' WHERE task_id = ?").run(id);
  const list = await (await f.sendText("/tasks", 910)).json();
  assert.match(list.text, /网站 · 已取消/);
  const details = await (await f.sendText("/task " + id, 911)).json();
  assert.match(details.text, /阶段：已取消/);
  assert.match(details.text, /运行结果：审核已取消/);
  assert.doesNotMatch(details.text, /运行结果：success|阶段：dispatched/);
});

test("Telegram messages must match both the allowlisted user and the private chat", async (t) => {
  const allowedChatId = chatId + 20;
  const f = fixture(t, { env: { ALLOWED_TG_CHAT_ID: String(allowedChatId) } });
  const allowedChat = { id: allowedChatId, type: "private" };
  const ignored = { ok: true, ignored: true };
  assert.deepEqual(await (await f.sendText("/help")).json(), ignored);
  assert.deepEqual(await (await f.sendText("/help", 100, chatId + 1, undefined, allowedChat)).json(), ignored);
  assert.deepEqual(await (await f.sendText("/help", 100, chatId, undefined, { ...allowedChat, type: "group" })).json(),
    ignored);
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM telegram_updates").get().count, 0);
  const response = await (await f.sendText("/help", 100, chatId, undefined, allowedChat)).json();
  assert.equal(response.method, "sendMessage");
  assert.equal(response.chat_id, allowedChatId);
  assert.equal(f.modelRequests.length, 0);
});

test("malformed model JSON falls back to a plain reply without a proposal or dispatch", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  const f = fixture(t, {
    model: () => modelContent("普通文本，不是 JSON"),
  });
  await f.sendText("修改赛车");
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 2);
  assert.deepEqual(warnings, [1, 2].map((attempt) => ({
    event: "model_reply_validation", update_id: 100, attempt, issue: "invalid_content_json",
  })));
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /暂时无法生成回复/);
  assert.equal(f.messages[0].reply_markup, undefined);
  assert.equal(f.chat().proposal, null);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("/model is local, shows eight available allowlisted options, and marks missing provider credentials", async (t) => {
  const f = fixture(t, { env: { DEEPSEEK_API_KEY: "fixture-deepseek", JARVIS_API_KEY: undefined } });
  const response = await f.sendText("/model", 100);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.method, "sendMessage");
  assert.match(body.text, /deepseek-flash/);
  assert.match(body.text, /标为未配置/);
  const rows = body.reply_markup.inline_keyboard;
  assert.equal(rows.length, 8);
  assert.deepEqual(rows.map(([button]) => button.callback_data.split(":")[1]),
    ["deepseek", "sol", "astra", "astra63", "fangzhou", "fangzhou62", "fangzhou63", "local"]);
  assert.ok(rows.flat().every((button) => Buffer.byteLength(button.callback_data) <= 64));
  assert.ok(rows[1][0].text.includes("未配置"));
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
});

test("/model selection is persistent, clears on /clear only the conversation, and reports in /status", async (t) => {
  const missing = fixture(t, { env: { JARVIS_API_KEY: undefined } });
  assert.match((await (await missing.sendText("/model gpt-6.1-sol", 90)).json()).text, /尚未配置 JARVIS_API_KEY/);
  assert.match((await (await missing.sendText("/status", 91)).json()).text, /当前聊天模型：deepseek-flash/);
  const f = fixture(t, { env: { JARVIS_API_KEY: "fixture-jarvis" } });
  assert.match((await (await f.sendText("/model gpt-6.1-sol", 100)).json()).text, /已切换聊天模型：gpt-6.1-sol/);
  f.restart();
  assert.match((await (await f.sendText("/status", 103)).json()).text, /当前聊天模型：gpt-6.1-sol/);
  await f.sendText("/clear", 104);
  f.restart();
  assert.match((await (await f.sendText("/status", 105)).json()).text, /当前聊天模型：gpt-6.1-sol/);
  await f.sendText("你好", 106);
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 1);
  assert.equal(f.modelRequests[0].url.pathname, "/v1/responses");
  assert.equal(f.modelRequests[0].body.model, "gpt-6.1-sol");
});

test("model keyboard consumes one allowlisted callback, invalidates stale keyboards and checks the caller", async (t) => {
  const f = fixture(t, { env: { JARVIS_API_KEY: "fixture-jarvis" } });
  const menu = await (await f.sendText("/model", 100)).json();
  const menuId = menu.reply_markup.inline_keyboard[1][0].callback_data.split(":")[2];
  const keyboard = { modelId: "sol", menuId, messageId: 101 };
  const rejectedUser = await (await f.callback("model", keyboard, 101, chatId + 1)).json();
  assert.deepEqual(rejectedUser, { ok: true, ignored: true });
  const selected = await (await f.callback("model", keyboard, 102)).json();
  assert.equal(selected.method, "answerCallbackQuery");
  assert.match(selected.text, /已切换聊天模型/);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.chat().proposal, null);
  await f.finishEffects();
  assert.ok(f.edits.some((edit) => edit.message_id === keyboard.messageId));
  assert.equal((await (await f.callback("model", keyboard, 102)).json()).method, "answerCallbackQuery");

  const stale = await (await f.callback("model", { ...keyboard, menuId: crypto.randomUUID() }, 103)).json();
  assert.equal(stale.method, "answerCallbackQuery");
  assert.match(stale.text, /已失效/);
  assert.match((await (await f.sendText("/status", 104)).json()).text, /当前聊天模型：gpt-6.1-sol/);
});

test("switching chat models prevents an in-flight old model response from recreating a draft", async (t) => {
  const started = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  const f = fixture(t, {
    env: { JARVIS_API_KEY: "fixture-jarvis" },
    model: () => { started.resolve(); return continuation.promise; },
  });
  await f.sendText("/model", 100);
  await f.sendText("帮我修改首页", 101);
  const pending = f.tick();
  await started.promise;
  const current = JSON.parse(f.chat().proposal ?? "null");
  assert.equal(current, null);
  const menu = await f.sendText("/model", 102);
  const keyboard = (await menu.json()).reply_markup.inline_keyboard[1][0];
  const [action, modelId, menuId] = keyboard.callback_data.split(":");
  assert.equal(action, "model");
  await f.callback("model", { modelId, menuId, messageId: 500 }, 103);
  continuation.resolve(modelReply("旧模型迟到的回复。", racingDraft));
  await pending;
  assert.equal(f.chat().proposal, null);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.messages.some(({ text }) => /迟到的回复/.test(text)), false);
});

test("a whitespace-only HTTP 200 reply is repaired once within the same deadline", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  let attempts = 0;
  const f = fixture(t, { model: () => ++attempts === 2 ? modelContent("   \n") : modelReply("可以聊聊。") });

  await f.sendText("你好");
  await f.tick();
  await f.tick();
  await f.sendText("接着说", 101);
  await f.tick();
  await f.tick();

  assert.equal(f.modelRequests.length, 3);
  const [, first, retry] = f.modelRequests;
  assert.equal(first.signal, retry.signal);
  assert.deepEqual(JSON.parse(first.body.messages[2].content), { reply: "可以聊聊。", proposal: null });
  assert.deepEqual(retry.body.messages.slice(1), first.body.messages.slice(1));
  assert.match(retry.body.messages[0].content, /重新生成简短的 JSON/);
  assert.deepEqual(warnings, [{ event: "model_reply_validation", update_id: 101, attempt: 1, issue: "empty_content" }]);
  assert.deepEqual(f.messages.map(({ text }) => text), ["可以聊聊。", "可以聊聊。"]);
  assert.equal(f.dispatches.length, 0);
});

test("valid replies with missing or invalid proposals stay plain and cannot dispatch", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  const replies = [{ reply: "你好。" }, { reply: "我们可以讨论。", proposal: { prompt: "修改首页" } }];
  const f = fixture(t, { model: () => modelContent(JSON.stringify(replies.shift())) });

  await f.sendText("你好");
  await f.tick();
  await f.tick();
  await f.sendText("修改首页", 101);
  await f.tick();
  await f.tick();

  assert.deepEqual(f.messages.map(({ text }) => text), ["你好。", "我们可以讨论。"]);
  assert.ok(f.messages.every(({ reply_markup }) => reply_markup === undefined));
  assert.equal(f.modelRequests.length, 2);
  assert.deepEqual(warnings.map(({ issue }) => issue), ["invalid_response_fields", "invalid_proposal"]);
  assert.equal(f.chat().proposal, null);
  assert.match((await (await f.sendText("/push", 102)).json()).text, /没有可确认/);
  assert.equal(f.dispatches.length, 0);
});

test("HTTP errors and truncated replies do not consume a second model request", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  const failures = [new Response(null, { status: 429 }), modelContent('{"reply":"未完成', "length")];
  const f = fixture(t, { model: () => failures.shift() });
  await f.sendText("你好");
  await f.tick();
  await f.tick();
  await f.sendText("再次问候", 101);
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests.length, 2);
  assert.match(f.messages[0].text, /模型请求太频繁/);
  assert.match(f.messages[1].text, /暂时无法生成回复/);
  assert.deepEqual(warnings.map(({ issue }) => issue), ["http_429", "incomplete_generation"]);
  assert.equal(f.messages.length, 2);
  assert.equal(f.dispatches.length, 0);
});

test("a model provider response with no choices retries and keeps the model prompt prefix stable", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  const responses = [modelReply("你好。"), Response.json({ choices: [] }), modelReply("现在是北京时间。")];
  const f = fixture(t, { model: () => responses.shift() });
  await f.sendText("你好");
  await f.tick();
  await f.tick();
  await f.sendText("几点了", 101);
  await f.tick();
  await f.tick();
  const [first, next, retry] = f.modelRequests.map(({ body }) => body.messages);
  assert.equal(first[0].content, next[0].content);
  assert.notEqual(first.at(-1).content, next.at(-1).content);
  assert.deepEqual(next.slice(1), retry.slice(1));
  assert.deepEqual(warnings.map(({ issue }) => issue), ["missing_choice"]);
  assert.equal(f.messages.at(-1).text, "现在是北京时间。");
});

test("a failed refinement clears its stale draft while keeping completed chat history", async (t) => {
  t.mock.method(console, "warn", () => {});
  const responses = [modelReply("已经整理成草案。", racingDraft), new Response(null, { status: 402 }), modelReply("你好。")];
  const f = fixture(t, { model: () => responses.shift() });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  await f.sendText("同时改按钮", 101);
  await f.tick();
  await f.tick();
  assert.match(f.messages[1].text, /余额不足/);
  assert.equal(f.chat().proposal, null);
  assert.equal(JSON.parse(f.chat().history).length, 1);
  await f.sendText("你好", 102);
  await f.tick();
  await f.tick();
  assert.equal(JSON.parse(f.modelRequests[2].body.messages.at(-1).content).previousDraft, undefined);
  assert.equal(f.dispatches.length, 0);
  await f.finishEffects();
});

test("a Telegram 429 retries the persisted reply once without asking the model again", async (t) => {
  const attempts = [
    Response.json({ ok: false, parameters: { retry_after: 5 } }, { status: 429 }),
    Response.json({ ok: true, result: { message_id: 12 } }),
  ];
  const f = fixture(t, { model: () => modelReply("提案见下。", racingDraft), telegram: () => attempts.shift() });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  const retry = f.db.prepare("SELECT state, due_at FROM telegram_updates WHERE update_id = 100").get();
  assert.equal(retry.state, "ready_retry");
  assert.equal(retry.due_at, Date.now() + 5000);
  assert.equal(JSON.parse(f.chat().proposal).messageId, null);
  f.restart();
  await f.tick();
  assert.deepEqual(f.messages[0], f.messages[1]);
  assert.equal(f.modelRequests.length, 1);
  assert.equal(JSON.parse(f.chat().proposal).messageId, 12);
  assert.equal(f.hasAlarm(), false);
  assert.equal(f.dispatches.length, 0);
});

test("an ambiguous Telegram failure is logged without resending the chat reply", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(event));
  const f = fixture(t, {
    model: () => modelReply("提案见下。", racingDraft),
    telegram: () => { throw new Error("connection reset"); },
  });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  assert.equal(f.messages.length, 1);
  assert.equal(f.hasAlarm(), false);
  assert.equal(f.chat().proposal, null);
  assert.deepEqual(warnings, [{ event: "telegram_reply_delivery_failed", update_id: 100, http_status: null }]);
});

test("a clear while a Telegram reply is waiting for retry cancels delivery", async (t) => {
  const f = fixture(t, {
    telegram: () => Response.json({ ok: false, parameters: { retry_after: 5 } }, { status: 429 }),
  });
  await f.sendText("你好");
  await f.tick();
  await f.tick();
  assert.ok(f.hasAlarm());
  await f.sendText("/clear", 101);
  await f.tick();
  assert.equal(f.messages.length, 1);
  assert.equal(f.hasAlarm(), false);
  assert.deepEqual(JSON.parse(f.chat().history), []);
});

test("missing GitHub dispatch config leaves chat usable and preserves an unconfirmed proposal", async (t) => {
  const f = fixture(t, { env: { GITHUB_DISPATCH_TOKEN: undefined }, model: () => modelReply("草案。", racingDraft) });
  assert.match((await (await f.sendText("/help", 101)).json()).text, /Midnight Arcade/);
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  const proposal = f.chat().proposal;
  assert.match((await (await f.sendText("/push", 102)).json()).text, /GitHub 配置待检查/);
  assert.equal(f.chat().proposal, proposal);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("the Worker supports an OpenAI-compatible model and base URL override", async (t) => {
  const f = fixture(t, {
    env: { LLM_BASE_URL: "https://example.invalid/api/v1/", LLM_MODEL: "compatible-chat" },
  });
  await f.sendText("你好");
  await f.tick();
  await f.tick();
  assert.equal(f.modelRequests[0].url.href, "https://example.invalid/api/v1/chat/completions");
  assert.equal(f.modelRequests[0].body.model, "compatible-chat");
  assert.equal(f.modelRequests[0].body.thinking, undefined);
  assert.equal(f.messages.length, 1);
  assert.equal(f.dispatches.length, 0);
});

test("a missing Worker model secret fails safely while control commands remain available", async (t) => {
  const f = fixture(t, { env: { DEEPSEEK_API_KEY: undefined } });
  await f.sendText("修改赛车");
  await f.tick();
  await f.tick();
  assert.match(f.messages[0].text, /DEEPSEEK_API_KEY/);
  assert.equal(f.messages[0].reply_markup, undefined);
  assert.match((await (await f.sendText("/clear", 101)).json()).text, /已清空对话历史/);
  assert.equal(f.task(), undefined);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
});

test("confirm consumes a presented proposal once across duplicate updates and repeated clicks", async (t) => {
  const f = fixture(t, { model: () => modelReply("草案已准备。", racingDraft) });
  await f.sendText("把赛车游戏改成暗黑风");
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  assert.ok(f.messages[0].text.includes(racingDraft.prompt));
  assert.equal(f.messages[0].reply_markup.inline_keyboard[0][0].callback_data, "confirm:" + proposal.id);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
  assert.deepEqual(await (await f.callback("confirm", proposal, 101, chatId + 1)).json(),
    { ok: true, ignored: true });
  assert.deepEqual(await (await f.callback("confirm", proposal, 102, chatId, { id: chatId + 1, type: "private" })).json(),
    { ok: true, ignored: true });
  assert.equal(f.task(), undefined);

  const clicks = await Promise.all([
    f.callback("confirm", proposal, 102), f.callback("confirm", proposal, 102),
    f.callback("confirm", proposal, 103),
  ]);
  const acks = await Promise.all(clicks.map((response) => response.json()));
  assert.ok(acks.every((ack) => ack.method === "answerCallbackQuery"));
  assert.equal(acks.filter((ack) => /已开始执行/.test(ack.text ?? "")).length, 1);
  assert.equal(f.chat().proposal, null);
  assert.equal(f.dispatches.length, 0);
  await f.finishEffects();
  assert.equal(f.edits.length, 1);
  assert.equal(f.messages.filter(({ text }) => /已开始执行/.test(text)).length, 1);
  f.restart();
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.dispatches[0].inputs.prompt, racingDraft.prompt);
  assert.equal(f.dispatches[0].inputs.model_id, "deepseek");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS total FROM tasks").get().total, 1);
});

test("full-project changes remain unqueued until explicit confirmation and dispatch with project scope", async (t) => {
  const projectPrompt = "为 Worker 新增任务查询接口和配套测试，保留现有功能。";
  const proposal = { tool: "project_edit", summary: "新增 Worker 查询接口", input: { prompt: projectPrompt } };
  const f = fixture(t, { model: () => modelReply("项目修改草案已整理，确认后执行。", proposal) });
  await f.sendText("在 Worker 里新增一个任务查询接口和测试", 20_001);
  await f.tick();
  await f.tick();
  const draft = JSON.parse(f.chat().proposal);
  assert.equal(draft.toolId, "project_edit");
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.messages.at(-1).reply_markup.inline_keyboard[0][0].text, "✅ 确认修改整个项目");

  await f.callback("confirm", draft, 20_002);
  await f.finishEffects();
  assert.equal(f.chat().proposal, null);
  assert.equal(f.task().scope, "project_add_modify_v1");
  assert.equal(f.dispatches.length, 0, "the project task waits for the Durable Object alarm");
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  const inputs = f.dispatches[0].inputs;
  assert.deepEqual({ prompt: inputs.prompt, task_id: inputs.task_id, model_id: inputs.model_id, scope: inputs.scope }, {
    prompt: projectPrompt, task_id: f.task().task_id, model_id: "deepseek", scope: "project_add_modify_v1",
  });
  assert.match(inputs.project_grant, /^[a-f0-9]{64}$/);
  const expectedProjectGrant = createHmac("sha256", "fixture-result-signature")
    .update("project-confirmation-v1\n")
    .update(JSON.stringify([f.task().task_id, "deepseek", projectPrompt, "project_add_modify_v1"]))
    .digest("hex");
  assert.equal(inputs.project_grant, expectedProjectGrant);
  assert.equal(inputs.auto_grant, undefined);
  await f.report(true);
  await f.completed("success");
  await f.tick();
  assert.match(f.messages.at(-1).text, /项目代码已通过检查并推送/);
  assert.match(f.messages.at(-1).text, /若本次修改了 Worker，其部署也已通过/);
});

test("maximum-length project proposals fit Telegram without truncating the confirmed instruction or scope", async (t) => {
  for (const tool of ["project_edit", "project_automation"]) {
    await t.test(tool, async (t) => {
      const prompt = "项目需求".repeat(749) + "完整尾部";
      assert.equal(prompt.length, 3000);
      const raw = tool === "project_edit"
        ? { tool, summary: "项目".repeat(80), input: { prompt } }
        : { ...automationProposal(1_800_000_000_000), tool, summary: "项目".repeat(80),
          input: { ...automationProposal(1_800_000_000_000).input, prompt } };
      const f = fixture(t, {
        model: () => modelReply("说明".repeat(750), raw),
        telegram: () => f.messages.at(-1).text.length > 4096
          ? Response.json({ ok: false }, { status: 400 })
          : Response.json({ ok: true, result: { message_id: f.messages.length } }),
      });
      await f.sendText("按完整项目需求安排", 20_011);
      await f.tick();
      await f.tick();
      const pending = JSON.parse(f.chat().proposal);
      assert.ok(pending.messageId);
      const visible = f.messages.at(-1).text;
      assert.ok(visible.length <= 4096);
      assert.ok(visible.includes(prompt), "the entire instruction must remain visible before confirmation");
      assert.match(visible, /禁止删除文件[\s\S]*AGENTS\.md 保持只读/);
      await f.callback("confirm", pending, 20_012);
      if (tool === "project_edit") {
        assert.equal(f.task().scope, "project_add_modify_v1");
        assert.equal(f.task().prompt, prompt);
      } else {
        const plan = f.db.prepare("SELECT tool_id,tool_config FROM automations").get();
        assert.equal(plan.tool_id, "project_edit");
        assert.equal(JSON.parse(plan.tool_config).prompt, prompt);
      }
    });
  }
});

test("an immediate project confirmation is claimed once across duplicate runs and restarts", async (t) => {
  const f = fixture(t);
  f.store.enqueueTask(20_021, chatId, "新增项目功能", "deepseek", "project_add_modify_v1");
  await f.store.schedule();
  assert.equal((await f.authorizeProject()).status, 409, "a task must be dispatched before a run may claim it");
  await f.tick();
  assert.equal((await f.authorizeProject({ secret: "fixture-wrong-signature" })).status, 401);
  assert.equal((await f.authorizeProject({ taskId: "invalid" })).status, 400);
  assert.equal((await f.authorizeProject({ workflowRunId: runId + 1 })).status, 409);
  assert.equal((await f.authorizeProject({ attempt: 2 })).status, 409);
  assert.equal((await f.authorizeProject()).status, 200);
  assert.equal(f.task().project_authorization_claimed, 1);
  assert.equal((await f.authorizeProject()).status, 409);
  f.restart();
  assert.equal((await f.authorizeProject({ workflowRunId: runId + 1 })).status, 409);
  assert.equal((await f.authorizeProject()).status, 409);
  assert.equal(f.dispatches.length, 1);
});

test("project authorization can bind the run before the workflow dispatch response arrives", async (t) => {
  const f = fixture(t, { dispatch: async () => {
    assert.equal(f.task().dispatch_state, "checking");
    assert.equal((await f.authorizeProject()).status, 200);
    return Response.json({ workflow_run_id: runId });
  } });
  f.store.enqueueTask(20_031, chatId, "新增项目功能", "deepseek", "project_add_modify_v1");
  await f.store.schedule();
  await f.tick();
  assert.equal(f.task().dispatch_state, "dispatched");
  assert.equal(f.task().run_id, runId);
  assert.equal(f.task().project_authorization_claimed, 1);
  assert.equal((await f.authorizeProject()).status, 409);
});

test("project authorization never claims legacy site tasks or scheduled project tasks", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  await f.tick();
  assert.equal((await f.authorizeProject()).status, 409);
  f.db.prepare("UPDATE tasks SET scope='project_add_modify_v1',automation_id=? WHERE task_id=?")
    .run(crypto.randomUUID(), f.task().task_id);
  assert.equal((await f.authorizeProject()).status, 409);
  assert.equal(f.task().project_authorization_claimed, 0);
});

test("cancel clears the proposal and a later push cannot execute it", async (t) => {
  const f = fixture(t, { model: () => modelReply("这里是草案。", racingDraft) });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  const cancelled = await (await f.callback("cancel", proposal, 101)).json();
  assert.equal(cancelled.method, "answerCallbackQuery");
  assert.match(cancelled.text, /已取消/);
  assert.equal(f.chat().proposal, null);
  await f.finishEffects();
  assert.equal(f.edits[0].message_id, proposal.messageId);
  assert.match((await (await f.sendText("/push", 102)).json()).text, /没有可确认/);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("/push only confirms a shown draft, and status distinguishes proposals from execution", async (t) => {
  const f = fixture(t, { model: () => modelReply("草案。", racingDraft) });
  await f.sendText("赛车暗黑风");
  await f.tick();
  assert.match((await (await f.sendText("/push", 101)).json()).text, /没有可确认/);
  assert.equal(f.task(), undefined);
  await f.tick();
  const pending = f.chat().proposal;
  assert.equal((await (await f.sendText("/help", 106)).json()).method, "sendMessage");
  assert.equal(f.chat().proposal, pending);
  assert.match((await (await f.sendText("/status", 102)).json()).text, /待确认提案.*赛车改成暗黑风/);
  assert.match((await (await f.sendText("/push", 103)).json()).text, /已开始执行/);
  assert.match((await (await f.sendText("/status", 104)).json()).text, /已入队/);
  assert.deepEqual(await (await f.sendText("/push", 103)).json(), { ok: true });
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.match((await (await f.sendText("/status", 105)).json()).text, /已派发，等待回执/);
});

test("a confirmed task keeps its proposal model after the chat switches models", async (t) => {
  const f = fixture(t, {
    initialModel: null,
    env: { JARVIS_API_KEY: "fixture-jarvis" },
    responses: (body) => {
      assert.equal(body.model, "gpt-6.1-sol");
      return Response.json({ status: "completed", model: body.model, output: [{ type: "message", role: "assistant",
        content: [{ type: "output_text", text: JSON.stringify({ reply: "草案已整理。", proposal: racingDraft }) }] }] });
    },
  });
  assert.match((await (await f.sendText("/status", 90)).json()).text, /当前聊天模型：gpt-6\.1-sol/);
  await f.sendText("修改赛车");
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  assert.equal(proposal.modelId, "sol");
  assert.match((await (await f.sendText("/push", 101)).json()).text, /已开始执行/);
  assert.equal(f.task().model_id, "sol");

  await f.sendText("/model deepseek", 102);
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.dispatches[0].inputs.model_id, "sol");
  assert.equal(f.modelRequests.length, 1);
  assert.equal(f.modelRequests[0].url.pathname, "/v1/responses");
  assert.match((await (await f.sendText("/status", 103)).json()).text, /已派发，等待回执/);
});

test("new chats default to Sol and legacy queued tasks without a model fail closed", async (t) => {
  const fresh = fixture(t, { initialModel: null, env: { JARVIS_API_KEY: "fixture-jarvis" } });
  assert.match((await (await fresh.sendText("/status", 90)).json()).text, /当前聊天模型：gpt-6\.1-sol/);

  const legacy = fixture(t);
  await legacy.seedTask(999);
  legacy.db.prepare("UPDATE tasks SET model_id=NULL").run();
  legacy.restart();
  await legacy.tick();
  assert.equal(legacy.dispatches.length, 0);
  assert.equal(legacy.task().dispatch_state, "failed");
  assert.equal(legacy.run().conclusion, "dispatch_failed");
});

test("/reset clears completed chat history, the pending proposal, and old buttons", async (t) => {
  const f = fixture(t, { model: () => modelReply("这里是草案。", racingDraft) });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  const reset = await (await f.sendText("/reset", 101)).json();
  assert.match(reset.text, /已清空对话历史/);
  assert.deepEqual(JSON.parse(f.chat().history), []);
  assert.equal(f.chat().proposal, null);
  await f.finishEffects();
  assert.equal(f.edits[0].message_id, proposal.messageId);
  assert.match((await (await f.callback("confirm", proposal, 102)).json()).text, /已失效/);
  assert.equal(f.task(), undefined);
});

test("a new message freezes the old button before a slow refinement finishes", async (t) => {
  const started = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  let turns = 0;
  const f = fixture(t, {
    model: (body) => {
      if (turns++ === 0) return modelReply("先定暗黑风。", racingDraft);
      started.resolve(body);
      return continuation.promise;
    },
  });
  await f.sendText("赛车暗黑风");
  await f.tick();
  await f.tick();
  const old = JSON.parse(f.chat().proposal);

  await f.sendText("同时保留适配手机", 101);
  assert.match((await (await f.callback("confirm", old, 102)).json()).text, /已失效/);
  const processing = f.tick();
  const modelInput = await started.promise;
  assert.ok(modelInput.messages.some(({ role, content }) => role === "user" && content === "赛车暗黑风"));
  assert.match(modelInput.messages.at(-1).content, /previousDraft/);
  assert.match((await (await f.sendText("/push", 103)).json()).text, /没有可确认/);
  assert.equal(f.task(), undefined);
  continuation.resolve(modelReply("已加上手机适配。", {
    ...racingDraft, prompt: racingDraft.prompt + "保留手机适配。",
  }));
  await processing;
  await f.tick();
  const updated = JSON.parse(f.chat().proposal);
  assert.notEqual(updated.id, old.id);
  assert.match(updated.input.prompt, /手机适配/);
  assert.equal(f.dispatches.length, 0);
});

test("a newer message suppresses a late proposal but carries the earlier user message into context", async (t) => {
  const started = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  let turns = 0;
  const f = fixture(t, {
    model: () => {
      if (turns++ === 0) {
        started.resolve();
        return continuation.promise;
      }
      return modelReply("我把前后两条一起考虑了。");
    },
  });
  await f.sendText("第一条需求", 100);
  const firstRun = f.tick();
  await started.promise;
  await f.sendText("补充要求", 101);
  continuation.resolve(modelReply("迟到草案", racingDraft));
  await firstRun;

  assert.equal(f.chat().proposal, null);
  assert.deepEqual(JSON.parse(f.chat().history), [{ user: "第一条需求", assistant: null }]);
  await f.tick();
  const messages = f.modelRequests[1].body.messages;
  assert.ok(messages.some(({ role, content }) => role === "user" && content === "第一条需求"));
  assert.ok(messages.some(({ role, content }) => role === "user" && content.includes("补充要求")));
  await f.tick();
  assert.equal(f.messages.length, 1);
  assert.equal(f.messages[0].text, "我把前后两条一起考虑了。");
  assert.deepEqual(JSON.parse(f.chat().history), [
    { user: "第一条需求", assistant: null },
    { user: "补充要求", assistant: "我把前后两条一起考虑了。" },
  ]);
  assert.equal(f.dispatches.length, 0);
});

test("a late model reply after /reset cannot recreate history, proposal, or dispatch", async (t) => {
  const started = Promise.withResolvers();
  const continuation = Promise.withResolvers();
  const f = fixture(t, {
    model: () => { started.resolve(); return continuation.promise; },
  });
  await f.sendText("赛车暗黑风");
  const processing = f.tick();
  await started.promise;
  const reset = await (await f.sendText("/reset", 101)).json();
  assert.match(reset.text, /已清空对话历史/);
  continuation.resolve(modelReply("迟到的草案。", racingDraft));
  await processing;
  if (f.hasAlarm()) await f.tick();
  assert.deepEqual(JSON.parse(f.chat().history), []);
  assert.equal(f.chat().proposal, null);
  assert.equal(f.messages.length, 0);
  assert.equal(f.task(), undefined);
  assert.equal(f.dispatches.length, 0);
});

test("Worker telemetry records counts from a truncated completion without logging its contents", async (t) => {
  const events = [];
  t.mock.method(console, "log", (event) => events.push(event));
  const result = {
    model: "deepseek-flash",
    choices: [{ finish_reason: "length", message: { content: "fixture reply text" } }],
    usage: { prompt_tokens: 460, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 460, completion_tokens: 128 },
  };
  t.mock.method(globalThis, "fetch", async () => Response.json(result));

  const completion = await fetchModelCompletion("telegram", "deepseek-flash", "https://fixture.invalid", {
    body: "fixture prompt text",
    headers: { Authorization: "Bearer fixture credential" },
  });
  assert.deepEqual(completion.data, result);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, "model_usage");
  assert.equal(events[0].source, "telegram");
  assert.equal(events[0].response_model, "deepseek-flash");
  assert.equal(events[0].prompt_cache_hit_tokens, 0);
  assert.equal(events[0].prompt_cache_miss_tokens, 460);
  assert.equal(events[0].completion_tokens, 128);
  assert.equal(events[0].truncated, true);
  assert.doesNotMatch(JSON.stringify(events[0]), /fixture|Authorization|content/);
});

test("/usage combines signed website-task totals with chat totals and deduplicates callbacks", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  const calls = [
    { call_index: 1, requested_model: "gpt-6.1-sol", response_model: "gpt-6.1-sol",
      outcome: "received", http_status: 200, prompt_tokens: 1200, prompt_cache_hit_tokens: 700,
      prompt_cache_miss_tokens: 500, completion_tokens: 340, reasoning_tokens: 22 },
    { call_index: 2, requested_model: "gpt-6.1-sol", response_model: null,
      outcome: "timeout", http_status: null, prompt_tokens: null, prompt_cache_hit_tokens: null,
      prompt_cache_miss_tokens: null, completion_tokens: null, reasoning_tokens: null },
  ];
  assert.equal((await f.reportUsage(calls, { secret: "wrong" })).status, 401);
  assert.equal((await f.reportUsage(calls)).status, 200);
  assert.equal((await f.reportUsage(calls)).status, 200);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM model_usage").get().count, 2);

  const before = f.modelRequests.length;
  const response = await f.sendText("/usage", 501);
  const text = (await response.json()).text;
  assert.match(text, /gpt-6\.1-sol（网站任务）/);
  assert.match(text, /今日 2 次，输入 1200 \/ 输出 340 tokens/);
  assert.match(text, /缓存命中 700，未命中 500，1 次用量未知/);
  assert.equal(f.modelRequests.length, before);
});

test("chat model token usage persists exact provider counts without storing prompts or replies", async (t) => {
  const f = fixture(t, { model: () => Response.json({
    model: "deepseek-flash",
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ reply: "用量测试回复", proposal: null }) } }],
    usage: { prompt_tokens: 95, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 75,
      completion_tokens: 18, completion_tokens_details: { reasoning_tokens: 2 } },
  }) });
  await f.sendText("绝不写进用量账本的测试问题");
  await f.tick();
  await f.tick();
  const row = f.db.prepare("SELECT * FROM model_usage").get();
  assert.equal(row.model_id, "deepseek-flash");
  assert.equal(row.source, "telegram");
  assert.equal(row.prompt_tokens, 95);
  assert.equal(row.cache_hit_tokens, 20);
  assert.equal(row.cache_miss_tokens, 75);
  assert.equal(row.completion_tokens, 18);
  assert.equal(row.reasoning_tokens, 2);
  assert.equal(JSON.stringify(row).includes("测试问题"), false);
  assert.equal(JSON.stringify(row).includes("用量测试回复"), false);
  assert.equal((await (await f.sendText("/usage", 502)).json()).method, "sendMessage");
  assert.equal(f.modelRequests.length, 1);
});

test("Actions telemetry separates known cache counts from unknown usage and preserves errors", async (t) => {
  const events = [];
  t.mock.method(console, "log", (line) => events.push(JSON.parse(line)));
  const timeout = new DOMException("fixture timeout", "TimeoutError");
  const responses = [
    Response.json({
      model: "live-model",
      choices: [{ finish_reason: "stop" }],
      usage: { prompt_tokens: 800, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens: 40 },
    }),
    Response.json({ model: "live-model", choices: [{ finish_reason: "stop" }] }),
    new Response("fixture failure", { status: 503 }),
    new Response("invalid JSON", { status: 200 }),
  ];
  t.mock.method(globalThis, "fetch", async () => {
    if (responses.length) return responses.shift();
    throw timeout;
  });

  const request = () => fetchModelCompletion("evolve", "requested-model", "https://fixture.invalid", {});
  await request();
  await request();
  const failure = await request();
  assert.equal(await failure.response.text(), "fixture failure");
  await assert.rejects(request(), SyntaxError);
  await assert.rejects(request(), (error) => error === timeout);

  assert.equal(events.length, 5);
  assert.equal(events[0].source, "evolve");
  assert.equal(events[0].requested_model, "requested-model");
  assert.equal(events[0].response_model, "live-model");
  assert.equal(events[0].prompt_cache_hit_tokens, 600);
  assert.equal(events[0].prompt_cache_miss_tokens, 200);
  assert.equal(events[0].truncated, false);
  assert.equal(events[1].completion_tokens, null);
  assert.equal(events[1].prompt_cache_hit_tokens, null);
  assert.equal(events[2].outcome, "http_error");
  assert.equal(events[2].http_status, 503);
  assert.equal(events[2].prompt_tokens, null);
  assert.equal(events[3].outcome, "invalid_response_json");
  assert.equal(events[4].outcome, "timeout");
  assert.equal(events[4].truncated, null);
});

test("local image commands never use the model or dispatch and offline PCs do not queue", async (t) => {
  const f = fixture(t, { env: { DEEPSEEK_API_KEY: undefined, GITHUB_DISPATCH_TOKEN: undefined } });
  assert.match((await (await f.sendText("/draw", 100)).json()).text, /用法/);
  assert.match((await (await f.sendText("/draw 雨窗边的橘猫", 101)).json()).text, /离线/);
  assert.equal(f.images().length, 0);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  assert.match((await (await f.sendText("/help", 102)).json()).text, /\/draw/);
  assert.match((await (await f.sendText("/status", 103)).json()).text, /生图电脑：在线/);
  assert.match((await (await f.sendText("/draw 雨窗边的橘猫", 104)).json()).text, /已入队/);
  assert.deepEqual(await (await f.sendText("/draw 雨窗边的橘猫", 104)).json(), { ok: true });
  assert.equal(f.images().length, 1);
  assert.equal(f.image().prompt, "雨窗边的橘猫");
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.task(), undefined);
  assert.equal(f.hasAlarm(), false);
});

test("image commands retain the existing private chat and sender allowlist", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  for (const response of [
    await f.sendText("/draw 橘猫", 100, chatId + 1),
    await f.sendText("/draw 橘猫", 101, chatId, undefined, { id: chatId + 1, type: "private" }),
    await f.sendText("/draw 橘猫", 102, chatId, undefined, { id: chatId, type: "group" }),
  ]) assert.deepEqual(await response.json(), { ok: true, ignored: true });
  assert.equal(f.images().length, 0);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
});

test("image bridge authenticates the exact body, route and timestamp and refuses missing secrets", async (t) => {
  const f = fixture(t);
  const path = "/bridge/images/claim";
  const payload = { agent_id: "home-pc" };
  assert.equal((await f.bridge(path, payload, { secret: "wrong" })).status, 401);
  assert.equal((await f.bridge(path, payload, { timestamp: "1000000000" })).status, 401);
  assert.equal((await f.bridge(path, payload, { tamper: true })).status, 401);
  assert.equal((await f.bridge(path, payload, { signedPath: "/bridge/images/heartbeat" })).status, 401);
  assert.equal((await f.bridge(path, payload, { headers: { "Content-Length": String(128 * 1024 + 1) } })).status, 413);
  assert.equal((await f.bridge(path, { agent_id: "another-pc" })).status, 403);
  assert.deepEqual(await (await f.bridge(path, payload)).json(), { ok: true, task: null });
  assert.equal(f.photos.length, 0);
});

test("a bridge without LOCAL_IMAGE_SECRET remains disabled", async (t) => {
  const f = fixture(t, { env: { LOCAL_IMAGE_SECRET: undefined } });
  assert.equal((await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).status, 503);
  assert.match((await (await f.sendText("/draw 橘猫")).json()).text, /尚未配置/);
  assert.equal(f.images().length, 0);
});

test("image claims resume the same persisted task and token after a long disconnect", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 橘猫");
  await f.sendText("/draw 雪山", 101);
  const fresh = await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json();
  assert.equal(fresh.newly_claimed, true);
  const first = fresh.task;
  const resumed = await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json();
  assert.equal(resumed.newly_claimed, false);
  assert.deepEqual(resumed.task, first);
  f.advance(6 * 60 * 60 * 1000);
  f.restart();
  const recovered = await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json();
  assert.deepEqual(recovered.task, first);
  assert.equal(recovered.newly_claimed, false);
  assert.equal(f.images().filter(({ state }) => state === "claimed").length, 1);
  assert.equal(f.images()[1].state, "expired");
  assert.equal((await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc", task_id: first.task_id,
    lease_token: "00000000-0000-0000-0000-000000000000" })).status, 403);
  const promptId = "11111111-1111-1111-1111-111111111111";
  assert.equal((await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc", task_id: first.task_id,
    lease_token: first.lease_token, comfy_prompt_id: promptId })).status, 200);
  assert.equal((await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task.comfy_prompt_id, promptId);
  assert.equal((await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc", task_id: first.task_id,
    lease_token: first.lease_token, comfy_prompt_id: "22222222-2222-2222-2222-222222222222" })).status, 409);
});

test("the image queue is bounded and unclaimed tasks expire", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  for (let id = 100; id < 103; id++) await f.sendText("/draw 一只猫", id);
  assert.match((await (await f.sendText("/draw 一只狗", 103)).json()).text, /队列已满/);
  assert.equal(f.images().length, 3);
  f.advance(10 * 60 * 1000 + 1);
  assert.deepEqual(await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json(), { ok: true, task: null });
  assert.ok(f.images().every(({ state, prompt }) => state === "expired" && prompt === null));
  await f.sendText("/draw 新任务", 104);
  assert.equal(f.images().filter(({ state }) => state === "queued").length, 1);
});

test("duplicate concurrent image results send one photo to the stored chat only", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 雨窗边的橘猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  const replies = await Promise.all([f.imageResult(task), f.imageResult(task), f.imageResult(task)]);
  const states = await Promise.all(replies.map((r) => r.json()));
  assert.ok(states.every(({ state }) => ["sent", "delivery_unknown"].includes(state)));
  assert.equal(f.photos.length, 1);
  assert.equal(f.photos[0].get("chat_id"), String(chatId));
  assert.equal(f.photos[0].get("photo").type, "image/png");
  assert.equal(f.image().state, "sent");
  assert.equal(f.image().prompt, null);
  f.restart();
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "sent" });
  assert.equal(f.photos.length, 1);
  assert.deepEqual(await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json(), { ok: true, task: null });
});

test("image result ownership, image signatures and caller supplied chat IDs are checked", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  assert.equal((await f.imageResult({ ...task, lease_token: "00000000-0000-0000-0000-000000000000" })).status, 403);
  assert.equal((await f.imageResult(task, { metadata: { chat_id: chatId + 1 } })).status, 400);
  assert.equal((await f.imageResult(task, { bytes: new TextEncoder().encode("not an image") })).status, 400);
  assert.equal((await f.imageResult(task, { type: "text/html" })).status, 400);
  assert.equal((await f.imageResult(task, { bytes: new Uint8Array(8 * 1024 * 1024 + 1) })).status, 400);
  assert.equal(f.photos.length, 0);
});

test("failed generation reports a fixed safe message without exposing local errors", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  const options = { status: "failed", metadata: { error: "private-local-error-token" } };
  assert.deepEqual(await (await f.imageResult(task, options)).json(), { ok: true, state: "failed" });
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /本地生图失败/);
  assert.ok(!f.messages[0].text.includes("private-local-error-token"));
  assert.equal(f.photos.length, 0);
  await f.imageResult(task, options);
  assert.equal(f.messages.length, 1);
});

test("known Telegram image 429 retries only after the advertised interval", async (t) => {
  let tries = 0;
  const f = fixture(t, { photo: () => ++tries === 1
    ? Response.json({ ok: false, parameters: { retry_after: 3 } }, { status: 429 })
    : Response.json({ ok: true, result: { message_id: 4000 } }) });
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  const limited = await f.imageResult(task);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("Retry-After"), "3");
  assert.equal((await f.imageResult(task)).status, 429);
  assert.equal(f.photos.length, 1);
  f.advance(3001);
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "sent" });
  assert.equal(f.photos.length, 2);
  await f.imageResult(task);
  assert.equal(f.photos.length, 2);
});

test("ambiguous Telegram image timeouts never automatically resend across restarts", async (t) => {
  const f = fixture(t, { photo: () => { throw new DOMException("fixture timeout", "TimeoutError"); } });
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "delivery_unknown" });
  f.restart();
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "delivery_unknown" });
  assert.equal(f.photos.length, 1);
  assert.match((await (await f.sendText("/status", 101)).json()).text, /发送结果待核实/);
});

test("a DO restart with a reserved image delivery cannot issue a second send", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  f.db.prepare("UPDATE image_tasks SET state = 'sending' WHERE task_id = ?").run(task.task_id);
  f.restart();
  assert.equal(f.image().state, "delivery_unknown");
  assert.equal(f.image().prompt, null);
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "delivery_unknown" });
  assert.equal(f.photos.length, 0);
});

test("Telegram image 5xx results remain ambiguous rather than repeating an upload", async (t) => {
  const f = fixture(t, { photo: () => Response.json({ ok: false }, { status: 502 }) });
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  assert.deepEqual(await (await f.imageResult(task)).json(), { ok: true, state: "delivery_unknown" });
  await f.imageResult(task);
  assert.equal(f.photos.length, 1);
});

test("terminal image metadata is pruned after seven days while active work is retained", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  await f.imageResult(task);
  f.advance(8 * 24 * 60 * 60 * 1000);
  await f.bridge("/bridge/images/claim", { agent_id: "home-pc" });
  assert.equal(f.images().length, 0);
});

const v2 = { agent_id: "home-pc", protocol_version: 2 };
async function previewTask(f, id = 100) {
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 水彩山间湖泊", id);
  return (await (await f.bridge("/bridge/images/claim", v2)).json()).task;
}

test("image schema upgrades old SQLite tables without dropping active tasks", async (t) => {
  const oldId = "11111111-1111-4111-8111-111111111111";
  const f = fixture(t, { beforeStore(db) {
    db.exec("CREATE TABLE image_agent (id INTEGER PRIMARY KEY,agent_id TEXT NOT NULL,last_seen INTEGER NOT NULL)");
    db.exec("CREATE TABLE image_tasks (task_id TEXT PRIMARY KEY,update_id INTEGER UNIQUE,chat_id INTEGER,prompt TEXT,created_at INTEGER,updated_at INTEGER,state TEXT,agent_id TEXT,lease_token TEXT,comfy_prompt_id TEXT,result_hash TEXT,retry_at INTEGER,send_tries INTEGER DEFAULT 0,telegram_message_id INTEGER)");
    db.prepare("INSERT INTO image_tasks(task_id,update_id,chat_id,prompt,created_at,updated_at,state) VALUES(?,?,?,?,?,?,?)")
      .run(oldId, 88, chatId, "旧任务", Date.now(), Date.now(), "queued");
  } });
  assert.equal(f.image().task_id, oldId);
  assert.equal(f.image().mode, "standard");
  assert.equal(f.image().requires_v2, 0);
  assert.equal(f.image().seed, null);
  assert.equal(f.image().prompt, "旧任务");
  f.restart();
  assert.equal(f.images().length, 1);
  assert.equal((await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task.mode, "standard");
});

test("preview is a local v2-only command while v1 standard draw stays compatible", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  assert.match((await (await f.sendText("/preview 一只猫", 100)).json()).text, /需要更新/);
  assert.equal(f.images().length, 0);
  assert.match((await (await f.sendText("/draw 一只猫", 101)).json()).text, /已入队/);
  assert.equal(f.image().mode, "standard");
  await f.bridge("/bridge/images/heartbeat", v2);
  assert.deepEqual(await (await f.sendText("/preview 一片森林", 102)).json(), { ok: true });
  assert.equal(f.images()[1].mode, "preview");
  assert.equal(f.images()[1].requires_v2, 1);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
});

test("preview webhook admits once and lets the durable progress message acknowledge it", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", v2);
  const response = await f.sendText("/preview 一只猫");
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(f.messages.length, 0);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
  await f.tick();
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0].text, /768 预览/);
  assert.equal(f.messages[0].reply_markup.inline_keyboard[0][0].callback_data, "img_cancel:" + f.image().task_id);
});

test("claim exposes preview parameters and refuses a v1 client for an active preview", async (t) => {
  const f = fixture(t);
  const task = await previewTask(f);
  assert.equal(task.mode, "preview");
  assert.equal(task.seed, null);
  assert.equal((await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).status, 409);
  assert.equal((await f.bridge("/bridge/images/heartbeat", { ...v2, protocol_version: 3 })).status, 400);
  assert.equal((await (await f.bridge("/bridge/images/claim", v2)).json()).newly_claimed, false);
});

test("a legacy v1 upload retry with a learned seed can still resume", async (t) => {
  const f = fixture(t, { photo: () => Response.json({ ok: false, parameters: { retry_after: 2 } }, { status: 429 }) });
  await f.bridge("/bridge/images/heartbeat", { agent_id: "home-pc" });
  await f.sendText("/draw 一只猫");
  const task = (await (await f.bridge("/bridge/images/claim", { agent_id: "home-pc" })).json()).task;
  await f.imageResult(task, { metadata: { seed: 12345 } });
  assert.equal(f.image().seed, 12345);
  const resumed = await f.bridge("/bridge/images/claim", { agent_id: "home-pc" });
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).task.task_id, task.task_id);
});

test("owned v2 progress validates phase and steps and status shows actual sample counts", async (t) => {
  const f = fixture(t);
  const task = await previewTask(f);
  const owner = { ...v2, task_id: task.task_id, lease_token: task.lease_token };
  for (const data of [
    { ...owner, phase: "invented" },
    { ...owner, phase: "sampling", progress_value: -1, progress_max: 8 },
    { ...owner, phase: "sampling", progress_value: 9, progress_max: 8 },
    { ...owner, phase: "sampling", progress_value: 1.5, progress_max: 8 },
    { ...v2, phase: "sampling" },
  ]) assert.equal((await f.bridge("/bridge/images/heartbeat", data)).status, 400);
  assert.equal((await f.bridge("/bridge/images/heartbeat", { ...owner, phase: "sampling", lease_token: "00000000-0000-0000-0000-000000000000" })).status, 403);
  assert.equal((await f.bridge("/bridge/images/heartbeat", { ...owner, phase: "sampling", progress_value: 3, progress_max: 8 })).status, 200);
  const status = (await (await f.sendText("/status", 101)).json()).text;
  assert.match(status, /采样中 3\/8/);
});

test("progress uses one message, coalesces updates and schedules edits at least 2.5 seconds apart", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 橘猫");
  await f.tick();
  const initial = f.image();
  assert.equal(f.messages.length, 1);
  assert.equal(initial.progress_message_id, 1);
  const task = (await (await f.bridge("/bridge/images/claim", v2)).json()).task;
  const owner = { ...v2, task_id: task.task_id, lease_token: task.lease_token };
  await f.bridge("/bridge/images/heartbeat", { ...owner, phase: "sampling", progress_value: 1, progress_max: 8 });
  await f.bridge("/bridge/images/heartbeat", { ...owner, phase: "sampling", progress_value: 3, progress_max: 8 });
  assert.equal(f.messages.length, 1);
  assert.ok(f.image().progress_due_at - f.image().progress_last_at >= 2500);
  await f.tick();
  assert.equal(f.progressEdits.length, 1);
  assert.equal(f.progressEdits[0].message_id, 1);
  assert.match(f.progressEdits[0].text, /3\/8/);
  assert.equal(f.image().progress_due_at, null);
});

test("progress respects Telegram Retry-After even when a newer phase arrives", async (t) => {
  let tries = 0;
  const f = fixture(t, { progress: () => ++tries === 1
    ? Response.json({ ok: false, parameters: { retry_after: 4 } }, { status: 429 })
    : Response.json({ ok: true, result: { message_id: 77 } }) });
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 小狗");
  await f.tick();
  const retryAt = f.image().progress_due_at;
  const task = (await (await f.bridge("/bridge/images/claim", v2)).json()).task;
  await f.bridge("/bridge/images/heartbeat", { ...v2, task_id: task.task_id, lease_token: task.lease_token, phase: "encoding" });
  assert.ok(f.image().progress_due_at >= retryAt);
  await f.tick();
  assert.equal(f.image().progress_message_id, 77);
  assert.equal(tries, 2);
});

test("an unknown initial progress send is not repeated after a restart", async (t) => {
  const f = fixture(t, { progress: () => { throw new DOMException("fixture", "TimeoutError"); } });
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 白猫");
  await f.tick();
  assert.equal(f.image().progress_state, "unknown");
  const task = (await (await f.bridge("/bridge/images/claim", v2)).json()).task;
  f.restart();
  await f.bridge("/bridge/images/heartbeat", { ...v2, task_id: task.task_id, lease_token: task.lease_token, phase: "generating" });
  assert.equal(f.image().progress_due_at, null);
  assert.equal(f.messages.length, 1);
});

test("timing metadata is bounded and does not permit arbitrary fields", async (t) => {
  const f = fixture(t);
  const task = await previewTask(f);
  for (const timings of [null, [], { unknown: 1 }, { sample_ms: -1 }, { sample_ms: "10" }, { sample_ms: 86400001 }, { sample_ms: null }]) {
    assert.equal((await f.imageResult(task, { metadata: { timings } })).status, 400);
  }
  for (const seed of [-1, 2 ** 48, 1.5]) assert.equal((await f.imageResult(task, { metadata: { seed } })).status, 400);
  const timings = { queue_ms: 3, comfy_ms: 1000, sample_ms: 700.5, preupload_total_ms: 1100 };
  assert.equal((await f.imageResult(task, { metadata: { seed: 123, timings } })).status, 200);
  assert.deepEqual(JSON.parse(f.image().timings), timings);
  assert.equal(f.image().seed, 123);
});

test("preview result saves the Telegram file id and offers bounded replay buttons", async (t) => {
  const f = fixture(t, { photo: () => Response.json({ ok: true, result: { message_id: 900,
    photo: [{ file_id: "small-file" }, { file_id: "large-file" }] } }) });
  const task = await previewTask(f);
  await f.imageResult(task, { metadata: { seed: 123 } });
  const row = f.image();
  assert.equal(row.photo_file_id, "large-file");
  assert.equal(row.prompt, null);
  assert.equal(row.replay_prompt, "水彩山间湖泊");
  const keyboard = JSON.parse(f.photos[0].get("reply_markup"));
  assert.deepEqual(keyboard.inline_keyboard.flat().map((b) => b.callback_data.split(":")[0]), ["img_more", "img_seed", "img_hd"]);
  assert.ok(keyboard.inline_keyboard.flat().every((b) => Buffer.byteLength(b.callback_data) < 64));
});

test("duplicate replay clicks create one child with the original mode and a fresh seed request", async (t) => {
  const f = fixture(t);
  const task = await previewTask(f);
  await f.imageResult(task, { metadata: { seed: 321 } });
  const card = { id: task.task_id, messageId: f.image().telegram_message_id };
  await Promise.all([f.callback("img_more", card, 101), f.callback("img_more", card, 101), f.callback("img_more", card, 102)]);
  assert.equal(f.images().length, 2);
  const child = f.images()[1];
  assert.equal(child.source_task_id, task.task_id);
  assert.equal(child.mode, "preview");
  assert.equal(child.seed, null);
  assert.equal(f.images()[0].actions_consumed, 1);
  assert.equal(f.modelRequests.length, 0);
  assert.equal(f.dispatches.length, 0);
});

test("same-seed and HD replay retain the seed and choose the proper profile", async (t) => {
  for (const action of ["img_seed", "img_hd"]) {
    const f = fixture(t);
    const task = await previewTask(f);
    await f.imageResult(task, { metadata: { seed: 456 } });
    await f.callback(action, { id: task.task_id, messageId: f.image().telegram_message_id }, 101);
    const child = f.images()[1];
    assert.equal(child.seed, 456);
    assert.equal(child.mode, action === "img_hd" ? "standard" : "preview");
    assert.equal(child.requires_v2, 1);
    const claim = (await (await f.bridge("/bridge/images/claim", v2)).json()).task;
    assert.equal(claim.seed, 456);
    assert.equal((await f.imageResult(claim, { metadata: { seed: 457 } })).status, 400);
  }
});

test("replay rejects forged source messages, foreign chats and expired cards", async (t) => {
  const f = fixture(t);
  const task = await previewTask(f);
  await f.imageResult(task, { metadata: { seed: 123 } });
  const messageId = f.image().telegram_message_id;
  assert.match((await (await f.callback("img_more", { id: task.task_id, messageId: messageId + 1 }, 101)).json()).text, /失效|过期/);
  await f.callback("img_more", { id: task.task_id, messageId }, 102, chatId + 1);
  assert.equal(f.images().length, 1);
  f.advance(24 * 60 * 60 * 1000 + 1);
  assert.match((await (await f.callback("img_more", { id: task.task_id, messageId }, 103)).json()).text, /过期/);
  assert.equal(f.images().length, 1);
  await f.sendText("/status", 104);
  assert.equal(f.image().replay_prompt, null);
});

test("only a queued task can be cancelled from its own progress message", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 山景");
  await f.tick();
  const task = f.image();
  assert.match((await (await f.callback("img_cancel", { id: task.task_id, messageId: task.progress_message_id + 1 }, 101)).json()).text, /不可用/);
  await f.callback("img_cancel", { id: task.task_id, messageId: task.progress_message_id }, 102);
  assert.equal(f.image().state, "cancelled");
  assert.equal(f.image().prompt, null);
  assert.equal(f.image().replay_prompt, null);
  assert.deepEqual(await (await f.bridge("/bridge/images/claim", v2)).json(), { ok: true, task: null });
});

test("claiming a task prevents its queued cancel button from interrupting generation", async (t) => {
  const f = fixture(t);
  await f.bridge("/bridge/images/heartbeat", v2);
  await f.sendText("/preview 天空");
  await f.tick();
  const row = f.image();
  await f.bridge("/bridge/images/claim", v2);
  const response = await (await f.callback("img_cancel", { id: row.task_id, messageId: row.progress_message_id }, 101)).json();
  assert.match(response.text, /不能取消/);
  assert.equal(f.image().state, "claimed");
});

test("old terminal task history is pruned while active and pending work is retained", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  const old = now - 100 * 24 * 60 * 60 * 1000;
  function insertTask(updateId, dispatchState, runRows = []) {
    const inserted = f.store.enqueueTask(updateId, chatId, "historical prompt", "deepseek");
    const taskId = inserted.task_id;
    const runIdForTask = 50_000_000 + updateId;
    f.db.prepare("UPDATE tasks SET created_at=?,dispatch_state=?,dispatch_due_at=NULL,run_id=? WHERE task_id=?")
      .run(old, dispatchState, runIdForTask, taskId);
    for (const [attempt, conclusion, notifyState, dueAt] of runRows) {
      f.db.prepare("INSERT INTO runs(task_id,run_id,attempt,conclusion,changed,commit_sha,summary,notify_state,notify_due_at) " +
        "VALUES(?,?,?,?,?,?,?,?,?)")
        .run(taskId, runIdForTask, attempt, conclusion, 1, commit, "历史摘要", notifyState, dueAt);
    }
    return taskId;
  }

  const delivered = insertTask(501, "dispatched", [[1, "success", "sent", null]]);
  const oldQueued = insertTask(502, "queued");
  const oldChecking = insertTask(503, "checking");
  const notificationPending = insertTask(504, "dispatched", [[1, "success", "queued", now + 10_000]]);
  const notificationInFlight = insertTask(505, "dispatched", [[1, "failure", "sending", null]]);
  const runIncomplete = insertTask(506, "dispatched", [[1, null, null, null]]);

  await f.sendText("/status", 507);

  const exists = (taskId) => Boolean(f.db.prepare("SELECT task_id FROM tasks WHERE task_id=?").get(taskId));
  assert.equal(exists(delivered), false);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE task_id=?").get(delivered).count, 0);
  for (const taskId of [oldQueued, oldChecking, notificationPending, notificationInFlight, runIncomplete]) {
    assert.equal(exists(taskId), true, "active or unnotified task must be kept");
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM runs WHERE task_id=?").get(notificationPending).count, 1);
});

test("terminal task retention cleanup deletes at most one bounded batch per call", async (t) => {
  const f = fixture(t);
  const old = Date.now() - 100 * 24 * 60 * 60 * 1000;
  for (let index = 0; index < 103; index++) {
    const inserted = f.store.enqueueTask(600 + index, chatId, "done", "deepseek");
    const taskId = inserted.task_id;
    const runIdForTask = 60_000_000 + index;
    f.db.prepare("UPDATE tasks SET created_at=?,dispatch_state='dispatched',dispatch_due_at=NULL,run_id=? WHERE task_id=?")
      .run(old, runIdForTask, taskId);
    f.db.prepare("INSERT INTO runs(task_id,run_id,attempt,conclusion,changed,commit_sha,summary,notify_state) " +
      "VALUES(?,?,1,'success',1,?,'done','sent')").run(taskId, runIdForTask, commit);
  }

  const pruned = f.store.storage.transactionSync(() => f.store.cleanupTerminalTasks());
  assert.equal(pruned, 100);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM tasks").get().count, 3);
  const next = f.store.storage.transactionSync(() => f.store.cleanupTerminalTasks());
  assert.equal(next, 3);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM tasks").get().count, 0);
});

test("Telegram intake schedules alarms within Cloudflare SQLite compound-select limits", async (t) => {
  const f = fixture(t);
  const response = await f.sendText("/status", 1_900);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).method, "sendMessage");
  assert.equal(f.modelRequests.length, 0);
});

test("confirmed reminder is scheduled once, duplicate confirmation is inert, and alarm sends once", async (t) => {
  const dueAt = new Date(1_800_000_000_000 + 5 * 60_000).toISOString();
  const f = fixture(t, { model: () => modelReply("确认后我会提醒你。", {
    tool: "reminder_create", summary: "提交资料提醒",
    input: { due_at: dueAt, message: "提交资料" },
  }) });
  await f.sendText("提醒我五分钟后提交资料", 2_100);
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM reminders").get().count, 0);
  assert.equal(f.messages[0].reply_markup.inline_keyboard[0][0].text, "✅ 确认设置提醒");

  await f.callback("confirm", proposal, 2_101);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM reminders").get().count, 1);
  assert.equal(f.db.prepare("SELECT state FROM reminders").get().state, "scheduled");
  await f.callback("confirm", proposal, 2_102);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM reminders").get().count, 1);

  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM reminders").get().state, "sent");
  assert.equal(f.messages.filter(({ text }) => text.startsWith("⏰ 提醒：")).length, 1);
});

test("reminder commands are local and cancellation is scoped to the chat", async (t) => {
  const dueAt = new Date(1_800_000_000_000 + 10 * 60_000).toISOString();
  const f = fixture(t, { model: () => modelReply("确认后我会提醒你。", {
    tool: "reminder_create", summary: "提交资料提醒",
    input: { due_at: dueAt, message: "提交资料" },
  }) });
  await f.sendText("提醒我十分钟后提交资料", 2_200);
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  await f.callback("confirm", proposal, 2_201);
  await f.finishEffects();

  const modelCalls = f.modelRequests.length;
  const list = await (await f.sendText("/reminders", 2_202)).json();
  const reminder = f.db.prepare("SELECT * FROM reminders").get();
  assert.match(list.text, new RegExp(reminder.reminder_id.slice(0, 8)));
  assert.equal(f.modelRequests.length, modelCalls);
  assert.match(f.store.cancelReminder(chatId + 1, reminder.reminder_id.slice(0, 8)), /没有找到/);
  const cancelled = await (await f.sendText("/cancelreminder " + reminder.reminder_id.slice(0, 8), 2_203)).json();
  assert.match(cancelled.text, /已取消提醒/);
  assert.equal(f.db.prepare("SELECT state FROM reminders").get().state, "cancelled");
  const invalid = await (await f.sendText("/cancelreminder 12345678%", 2_204)).json();
  assert.match(invalid.text, /格式无效/);
  assert.equal(f.modelRequests.length, modelCalls);
});

test("a reminder interrupted during Telegram delivery is marked unknown and never retried", async (t) => {
  const dueAt = new Date(1_800_000_000_000 + 5 * 60_000).toISOString();
  const f = fixture(t, { model: () => modelReply("确认后我会提醒你。", {
    tool: "reminder_create", summary: "提交资料提醒",
    input: { due_at: dueAt, message: "提交资料" },
  }) });
  await f.sendText("提醒我五分钟后提交资料", 2_300);
  await f.tick();
  await f.tick();
  const proposal = JSON.parse(f.chat().proposal);
  await f.callback("confirm", proposal, 2_301);
  await f.finishEffects();
  f.db.prepare("UPDATE reminders SET state='sending',next_at=NULL").run();
  f.restart();
  assert.equal(f.db.prepare("SELECT state FROM reminders").get().state, "unknown");
  await f.tick();
  assert.equal(f.messages.filter(({ text }) => text.startsWith("⏰ 提醒：")).length, 0);
  assert.equal(f.modelRequests.length, 1);
});

function automationProposal(now, overrides = {}) {
  const firstAt = new Date(now + 10 * 60_000 + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + "+08:00";
  return {
    tool: "site_automation",
    summary: "每日维护活动文案",
    input: {
      prompt: "仅更新活动页中的一段文案，保留现有功能。",
      first_at: firstAt,
      frequency: "once",
      weekdays: [],
      max_runs: 1,
      ...overrides,
    },
  };
}

test("site automation proposal validation requires an exact, bounded schedule", () => {
  const now = 1_800_000_000_000;
  const proposal = automationProposal(now);
  const normalized = normalizeToolProposal(proposal, now);
  assert.equal(normalized.toolId, "site_automation");
  assert.equal(normalized.input.maxRuns, 1);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, weekdays: undefined } }, now), null);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, first_at: "2026-12-20T09:00:00Z" } }, now), null);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, max_runs: 31 } }, now), null);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, frequency: "weekly",
    weekdays: [1], first_at: "2026-12-20T09:00:00+08:00" } }, now), null);
});

test("automation schema upgrades existing task rows without dropping them", (t) => {
  const legacyTaskId = "11111111-1111-4111-8111-111111111111";
  const f = fixture(t, { beforeStore(db) {
    db.exec("CREATE TABLE tasks (task_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, update_id INTEGER NOT NULL UNIQUE, " +
      "created_at INTEGER NOT NULL, prompt TEXT, run_id INTEGER UNIQUE, dispatch_state TEXT NOT NULL, " +
      "dispatch_due_at INTEGER, checks INTEGER NOT NULL DEFAULT 0)");
    db.prepare("INSERT INTO tasks(task_id,chat_id,update_id,created_at,prompt,dispatch_state) VALUES(?,?,?,?,?,'queued')")
      .run(legacyTaskId, chatId, 42, 1_800_000_000_000, "旧任务");
  } });
  const columns = f.db.prepare("PRAGMA table_info(tasks)").all().map(({ name }) => name);
  assert.ok(columns.includes("model_id"));
  assert.ok(columns.includes("automation_id"));
  assert.ok(columns.includes("scope"));
  assert.ok(columns.includes("project_authorization_claimed"));
  assert.equal(f.db.prepare("SELECT scope FROM tasks WHERE task_id=?").get(legacyTaskId).scope, "site_v1");
  assert.equal(f.db.prepare("SELECT task_id,prompt FROM tasks WHERE task_id=?").get(legacyTaskId).prompt, "旧任务");
});

test("automation schema migration preserves legacy schedules and maps their payload to the registry", (t) => {
  const automationId = "22222222-2222-4222-8222-222222222222";
  const f = fixture(t, { beforeStore(db) {
    db.exec("CREATE TABLE site_automations (automation_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, " +
      "proposal_id TEXT NOT NULL UNIQUE, confirmation_update_id INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL, " +
      "summary TEXT NOT NULL, prompt TEXT NOT NULL, model_id TEXT NOT NULL, first_at INTEGER NOT NULL, " +
      "frequency TEXT NOT NULL, weekdays TEXT NOT NULL, max_runs INTEGER NOT NULL, " +
      "run_count INTEGER NOT NULL DEFAULT 0, next_at INTEGER, state TEXT NOT NULL, last_error TEXT)");
    db.exec("CREATE TABLE automation_runs (automation_id TEXT NOT NULL REFERENCES site_automations(automation_id), " +
      "scheduled_for INTEGER NOT NULL, run_number INTEGER NOT NULL, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(task_id), " +
      "state TEXT NOT NULL, conclusion TEXT, authorization_claimed INTEGER NOT NULL DEFAULT 0, workflow_run_id INTEGER, " +
      "PRIMARY KEY (automation_id, scheduled_for))");
    db.prepare("INSERT INTO site_automations (automation_id,chat_id,proposal_id,confirmation_update_id,created_at," +
      "summary,prompt,model_id,first_at,frequency,weekdays,max_runs,next_at,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'active')")
      .run(automationId, chatId, "legacy-proposal", 5_000, 1_800_000_000_000, "旧网站任务", "修改赛车提示", "deepseek",
        1_800_000_600_000, "once", "[]", 1, 1_800_000_600_000);
  } });
  const row = f.db.prepare("SELECT * FROM automations WHERE automation_id=?").get(automationId);
  assert.equal(row.summary, "旧网站任务");
  assert.equal(row.tool_id, "site_edit");
  assert.equal(row.tool_version, 1);
  assert.deepEqual(JSON.parse(row.tool_config), { prompt: "修改赛车提示" });
  assert.equal(f.db.prepare("PRAGMA foreign_key_list(automation_runs)").all()
    .find(({ from }) => from === "automation_id").table, "automations");
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='site_automations'").get(), undefined);
});

test("confirmed site automation dispatches once, consumes a one-use grant, and reports completion", async (t) => {
  const f = fixture(t);
  const raw = automationProposal(1_800_000_000_000);
  const normalized = normalizeToolProposal(raw, 1_800_000_000_000);
  const proposal = {
    ...normalized,
    id: crypto.randomUUID(), toolId: "site_automation", toolVersion: 1, modelId: "deepseek",
  };
  const created = f.store.createAutomation(3_001, chatId, proposal);
  assert.ok(created);
  await f.store.schedule();
  await f.tick();

  const task = f.task();
  assert.equal(task.automation_id, created.automationId);
  assert.equal(f.dispatches.length, 1);
  const inputs = f.dispatches[0].inputs;
  assert.equal(inputs.task_id, task.task_id);
  assert.equal(inputs.automation_id, created.automationId);
  assert.match(inputs.auto_grant, /^[a-f0-9]{64}$/);
  const automationPrompt = f.db.prepare("SELECT prompt FROM automations WHERE automation_id=?")
    .get(created.automationId).prompt;
  const expectedGrant = createHmac("sha256", "fixture-result-signature")
    .update("site-automation-v1\n")
    .update(JSON.stringify([task.task_id, created.automationId, "deepseek", automationPrompt]))
    .digest("hex");
  assert.equal(inputs.auto_grant, expectedGrant);

  assert.equal((await f.authorizeAutomation({ automationId: created.automationId, secret: "wrong-secret" })).status, 401);
  const [first, duplicate] = await Promise.all([
    f.authorizeAutomation({ automationId: created.automationId }),
    f.authorizeAutomation({ automationId: created.automationId }),
  ]);
  assert.deepEqual([first.status, duplicate.status].sort(), [200, 409]);
  assert.equal(f.db.prepare("SELECT authorization_claimed FROM automation_runs").get().authorization_claimed, 1);
  assert.equal((await f.authorizeAutomation({ automationId: created.automationId, attempt: 2 })).status, 400);

  await f.report(true);
  await f.completed("success");
  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM automations").get().state, "completed");
  assert.match(f.messages.at(-1).text, /定时自动化：每日维护活动文案 · 第 1\/1 次/);
  assert.match(f.messages.at(-1).text, /代码已推送/);
});

test("confirmed project automation persists its scope and signs a project-only one-use grant", async (t) => {
  const now = 1_800_000_000_000;
  const firstAt = new Date(now + 10 * 60_000 + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + "+08:00";
  const raw = {
    tool: "project_automation", summary: "每周扩展 Worker", input: {
      prompt: "每次给 commander-worker 新增一项查询能力并补测试，不删除文件。",
      first_at: firstAt, frequency: "once", weekdays: [], max_runs: 1,
    },
  };
  const normalized = normalizeToolProposal(raw, now);
  assert.equal(normalized.toolId, "project_automation");
  const f = fixture(t);
  const proposal = { ...normalized, id: crypto.randomUUID(), toolVersion: 1, modelId: "astra" };
  const created = f.store.createAutomation(20_101, chatId, proposal);
  assert.ok(created);
  assert.throws(() => f.store.enqueueTask(20_102, chatId, "invalid scope", "astra", "unreviewed"), /Unsupported project permissions/);
  await f.store.schedule();
  await f.tick();
  const task = f.task();
  assert.equal(task.scope, "project_add_modify_v1");
  const inputs = f.dispatches[0].inputs;
  assert.equal(inputs.scope, "project_add_modify_v1");
  assert.equal(inputs.model_id, "astra");
  assert.equal(inputs.automation_id, created.automationId);
  const expectedGrant = createHmac("sha256", "fixture-result-signature")
    .update("project-automation-v1\n")
    .update(JSON.stringify([task.task_id, created.automationId, "astra", raw.input.prompt, "project_add_modify_v1"]))
    .digest("hex");
  assert.equal(inputs.auto_grant, expectedGrant);
  assert.equal((await f.authorizeAutomation({ automationId: created.automationId })).status, 200);
  assert.equal(f.task().project_authorization_claimed, 1);
  await f.completed("failure");
  assert.equal((await f.authorizeProject({ attempt: 2 })).status, 200);
  assert.equal(f.db.prepare("SELECT state FROM automations WHERE automation_id=?").get(created.automationId).state, "failed",
    "recovering one occurrence must not reactivate future scheduled runs");
});

test("Telegram proposal requires one approval and waits until its scheduled time", async (t) => {
  const fixedNow = 1_800_000_000_000;
  const proposal = automationProposal(fixedNow);
  const f = fixture(t, { model: () => modelReply("请核对范围和次数，然后授权自动执行。", proposal) });
  await f.sendText("每天运行一次这个更新，今天下午按要求优化活动文案", 3_051);
  await f.tick();
  await f.tick();
  const pending = JSON.parse(f.chat().proposal);
  assert.equal(pending.toolId, "site_automation");
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);
  assert.equal(f.messages.at(-1).reply_markup.inline_keyboard[0][0].text, "✅ 授权自动运行");

  await f.callback("confirm", pending, 3_052);
  await f.finishEffects();
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 1);
  assert.equal(f.dispatches.length, 0, "confirmation authorizes the schedule but does not run it early");
  await f.callback("confirm", pending, 3_053);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 1,
    "the consumed proposal cannot create a second automation");

  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.dispatches[0].inputs.automation_id,
    f.db.prepare("SELECT automation_id FROM automations").get().automation_id);
});

test("site automation commands pause, resume, and terminate without model calls", async (t) => {
  const f = fixture(t);
  const normalized = normalizeToolProposal(
    automationProposal(1_800_000_000_000, { frequency: "daily", max_runs: 3 }), 1_800_000_000_000,
  );
  const proposal = { ...normalized, id: crypto.randomUUID(), modelId: "deepseek" };
  const created = f.store.createAutomation(3_111, chatId, proposal);
  assert.ok(created);
  const calls = f.modelRequests.length;

  const paused = await f.sendText("/pauseautomation " + created.automationId.slice(0, 8), 3_112);
  assert.match((await paused.json()).text, /已暂停/);
  assert.equal(f.db.prepare("SELECT state,next_at FROM automations").get().next_at, null);
  assert.match(f.store.setAutomationState(chatId, created.automationId.slice(0, 8), "resume"), /已恢复/);
  assert.ok(f.db.prepare("SELECT next_at FROM automations").get().next_at > 1_800_000_000_000);
  assert.match(f.store.setAutomationState(chatId, created.automationId.slice(0, 8), "delete"), /已终止/);
  assert.equal(f.db.prepare("SELECT state,next_at FROM automations").get().state, "cancelled");
  assert.equal(f.modelRequests.length, calls);
});

test("a delayed alarm runs one missed occurrence and skips backlog bursts", (t) => {
  const f = fixture(t);
  const normalized = normalizeToolProposal(
    automationProposal(1_800_000_000_000, { frequency: "daily", max_runs: 10 }), 1_800_000_000_000,
  );
  const proposal = { ...normalized, id: crypto.randomUUID(), modelId: "deepseek" };
  const created = f.store.createAutomation(3_121, chatId, proposal);
  assert.ok(created);

  const now = 1_800_000_000_000 + 4 * 24 * 60 * 60 * 1000;
  const occurrence = f.store.enqueueDueAutomation(now);
  assert.ok(occurrence);
  assert.equal(f.db.prepare("SELECT run_count FROM automations").get().run_count, 1);
  assert.ok(f.db.prepare("SELECT next_at FROM automations").get().next_at > now);
  assert.equal(f.store.enqueueDueAutomation(now), null);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automation_runs").get().count, 1);
});

test("failed scheduled site edit stops future runs and is manageable through local commands", async (t) => {
  const f = fixture(t);
  const raw = automationProposal(1_800_000_000_000, { frequency: "daily", max_runs: 3 });
  const normalized = normalizeToolProposal(raw, 1_800_000_000_000);
  const proposal = {
    ...normalized,
    id: crypto.randomUUID(), toolId: "site_automation", toolVersion: 1, modelId: "deepseek",
  };
  const created = f.store.createAutomation(3_101, chatId, proposal);
  assert.ok(created);
  await f.store.schedule();
  await f.tick();
  await f.authorizeAutomation({ automationId: created.automationId });
  await f.completed("failure");
  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM automations").get().state, "failed");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automation_runs").get().count, 1);
  const modelCalls = f.modelRequests.length;
  const list = await f.sendText("/automations", 3_102);
  assert.match((await list.json()).text, /每日维护活动文案/);
  assert.equal(f.modelRequests.length, modelCalls);
});

function urlMonitorProposal(now, overrides = {}) {
  const firstAt = new Date(now + 10 * 60_000 + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + "+08:00";
  return {
    tool: "url_monitor_automation",
    summary: "检查公开服务状态",
    input: {
      urls: ["https://status.cloudflare.com/", "https://www.cloudflare.com/"],
      first_at: firstAt,
      frequency: "once",
      weekdays: [],
      max_runs: 1,
      ...overrides,
    },
  };
}

test("URL monitor proposal validates target, schedule, and exact fields", () => {
  const now = 1_800_000_000_000;
  const proposal = urlMonitorProposal(now);
  const normalized = normalizeToolProposal(proposal, now);
  assert.equal(normalized.toolId, "url_monitor_automation");
  assert.deepEqual(normalized.input.urls, proposal.input.urls);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, urls: ["http://example.org/"] } }, now), null);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, secret: "must-reject" } }, now), null);
  assert.equal(normalizeToolProposal({ ...proposal, input: { ...proposal.input, first_at: "2026-12-20T09:00:00Z" } }, now), null);
});

test("confirmed URL monitor runs HEAD checks once at schedule time and reports without model or GitHub calls", async (t) => {
  const fixedNow = 1_800_000_000_000;
  const proposal = urlMonitorProposal(fixedNow);
  const f = fixture(t, {
    model: () => modelReply("已整理只读巡检计划，确认后按时检查。", proposal),
    health: async (_url, init) => {
      assert.equal(init.method, "HEAD");
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 204 });
    },
  });
  await f.sendText("定时检查这些网址", 4_001);
  await f.tick();
  await f.tick();
  const pending = JSON.parse(f.chat().proposal);
  assert.equal(pending.toolId, "url_monitor_automation");
  assert.equal(f.healthRequests.length, 0);
  await f.callback("confirm", pending, 4_002);
  await f.finishEffects();
  const automation = f.db.prepare("SELECT * FROM automations").get();
  assert.equal(automation.tool_id, "url_health_check");
  assert.equal(JSON.parse(automation.tool_config).urls.length, 2);
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.healthRequests.length, 0, "confirming a schedule does not run it early");

  const modelCalls = f.modelRequests.length;
  await f.tick();
  assert.equal(f.healthRequests.length, 2);
  assert.ok(f.healthRequests.every(({ init }) => init.method === "HEAD" && init.redirect === "manual"));
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.modelRequests.length, modelCalls, "scheduled checks do not call any model");
  assert.match(f.messages.at(-1).text, /定时网址巡检：检查公开服务状态/);
  assert.match(f.messages.at(-1).text, /HTTP 204/);
  assert.match(f.messages.at(-1).text, /未读取页面内容/);
  assert.equal(f.db.prepare("SELECT state FROM automations").get().state, "completed");

  const executionId = f.db.prepare("SELECT execution_id FROM automation_executions").get().execution_id;
  const notificationCount = f.messages.length;
  await f.store.executeWorkerAutomation({ executionId });
  assert.equal(f.messages.length, notificationCount, "duplicate execution claim cannot send a second report");
});

test("a queued worker automation resumes after a Durable Object restart", async (t) => {
  const now = 1_800_000_000_000;
  const f = fixture(t, { health: async () => new Response(null, { status: 200 }) });
  const normalized = normalizeToolProposal(urlMonitorProposal(now, {
    frequency: "daily", max_runs: 2,
  }), now);
  const proposal = { ...normalized, id: crypto.randomUUID(), modelId: "deepseek" };
  const created = f.store.createAutomation(4_101, chatId, proposal);
  assert.ok(created);
  const queued = f.store.enqueueDueAutomation(now + 10 * 60_000);
  assert.ok(queued.executionId);
  assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "queued");

  f.restart();
  await f.store.schedule();
  await f.tick();
  assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "sent");
  assert.equal(f.healthRequests.length, 2);
  assert.match(f.messages.at(-1).text, /定时网址巡检/);
});

test("pausing a queued worker automation cancels it before a restart can run it", async (t) => {
  const now = 1_800_000_000_000;
  const f = fixture(t, { health: async () => new Response(null, { status: 200 }) });
  const normalized = normalizeToolProposal(urlMonitorProposal(now, {
    frequency: "daily", max_runs: 2,
  }), now);
  const proposal = { ...normalized, id: crypto.randomUUID(), modelId: "deepseek" };
  const created = f.store.createAutomation(4_201, chatId, proposal);
  assert.ok(created);
  f.store.enqueueDueAutomation(now + 10 * 60_000);
  assert.match(f.store.setAutomationState(chatId, created.automationId.slice(0, 8), "pause"), /已暂停/);
  assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "cancelled");
  assert.equal(f.db.prepare("SELECT run_count FROM automations").get().run_count, 0);

  f.restart();
  await f.store.alarm();
  assert.equal(f.healthRequests.length, 0);
  assert.equal(f.messages.length, 0);
});

test("a worker automation interrupted while running stops after restart without retrying", async (t) => {
  for (const frequency of ["once", "daily"]) {
    for (const paused of [false, true]) {
      await t.test(frequency + (paused ? " paused" : " active"), async (t) => {
        const now = 1_800_000_000_000;
        const f = fixture(t);
        const normalized = normalizeToolProposal(urlMonitorProposal(now, {
          frequency, max_runs: frequency === "once" ? 1 : 3,
        }), now);
        const created = f.store.createAutomation(4_211, chatId, {
          ...normalized, id: crypto.randomUUID(), modelId: "deepseek",
        });
        f.advance(normalized.input.firstAt - now);
        const occurrence = f.store.enqueueDueAutomation(normalized.input.firstAt);
        // Persist the state left behind when the process dies during external I/O.
        f.db.prepare("UPDATE automation_executions SET state='running',started_at=? WHERE execution_id=?")
          .run(normalized.input.firstAt, occurrence.executionId);
        if (paused) {
          assert.match(f.store.setAutomationState(chatId, created.automationId, "pause"), /已暂停/);
        }

        f.restart();
        const automation = f.db.prepare("SELECT state,next_at,run_count,last_error FROM automations").get();
        assert.equal(automation.state, "failed");
        assert.equal(automation.next_at, null);
        assert.equal(automation.run_count, 1, "an uncertain run must not restore its execution allowance");
        assert.match(automation.last_error, /中断.*待核实/);
        const execution = f.db.prepare("SELECT state,completed_at FROM automation_executions").get();
        assert.equal(execution.state, "unknown");
        assert.equal(execution.completed_at, normalized.input.firstAt);
        assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations WHERE state IN ('active','paused')")
          .get().count, 0, "an interrupted plan must release its active-plan slot");
        assert.match(f.store.automationList(chatId), /已停止（失败）.*中断/);

        f.advance(7 * 24 * 60 * 60 * 1000);
        f.restart();
        await f.store.alarm();
        await f.store.executeWorkerAutomation(occurrence);
        assert.deepEqual(f.db.prepare("SELECT state,next_at,run_count,last_error FROM automations").get(), automation);
        assert.deepEqual(f.db.prepare("SELECT state,completed_at FROM automation_executions").get(), execution);
        assert.equal(f.healthRequests.length, 0);
        assert.equal(f.messages.length, 0, "uncertain external effects must not be replayed");
      });
    }
  }
});

test("restart preserves a cancelled worker plan and does not stop a plan for an earlier uncertain report", async (t) => {
  for (const cancelled of [false, true]) {
    await t.test(cancelled ? "cancelled during execution" : "earlier uncertain delivery", async (t) => {
      const now = 1_800_000_000_000;
      const f = fixture(t);
      const normalized = normalizeToolProposal(urlMonitorProposal(now, { frequency: "daily", max_runs: 3 }), now);
      const created = f.store.createAutomation(4_212, chatId, {
        ...normalized, id: crypto.randomUUID(), modelId: "deepseek",
      });
      f.advance(normalized.input.firstAt - now);
      const occurrence = f.store.enqueueDueAutomation(normalized.input.firstAt);
      f.db.prepare("UPDATE automation_executions SET state=? WHERE execution_id=?")
        .run(cancelled ? "running" : "unknown", occurrence.executionId);
      if (cancelled) assert.match(f.store.setAutomationState(chatId, created.automationId, "delete"), /已终止/);
      const before = f.db.prepare("SELECT state,next_at,run_count,last_error FROM automations").get();

      f.restart();
      assert.deepEqual(f.db.prepare("SELECT state,next_at,run_count,last_error FROM automations").get(), before);
      assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "unknown");
    });
  }
});

test("finishing a paused worker automation completes only its final run and preserves terminal states", async (t) => {
  for (const scenario of [
    { frequency: "once", maxRuns: 1, action: "pause", expected: "completed" },
    { frequency: "daily", maxRuns: 2, action: "pause", expected: "completed", final: true },
    { frequency: "daily", maxRuns: 2, action: "pause", expected: "paused" },
    { frequency: "once", maxRuns: 1, action: "delete", expected: "cancelled" },
    { frequency: "once", maxRuns: 1, action: "fail", expected: "failed" },
  ]) {
    await t.test(scenario.frequency + " " + scenario.action + " -> " + scenario.expected, async (t) => {
      const now = 1_800_000_000_000;
      let enterReport, releaseReport;
      let reportCount = 0;
      const reporting = new Promise((resolve) => { enterReport = resolve; });
      const finishReport = new Promise((resolve) => { releaseReport = resolve; });
      const f = fixture(t, { telegram: async () => {
        reportCount++;
        if (reportCount === (scenario.final ? 2 : 1)) {
          enterReport();
          await finishReport;
        }
        return Response.json({ ok: true, result: { message_id: reportCount } });
      } });
      const normalized = normalizeToolProposal(urlMonitorProposal(now, {
        frequency: scenario.frequency, max_runs: scenario.maxRuns,
      }), now);
      const created = f.store.createAutomation(4_213, chatId, {
        ...normalized, id: crypto.randomUUID(), modelId: "deepseek",
      });
      if (scenario.final) {
        // Finish the first occurrence normally before pausing the final one.
        f.advance(normalized.input.firstAt - now);
        const first = f.store.enqueueDueAutomation(normalized.input.firstAt);
        await f.store.executeWorkerAutomation(first);
      }
      const dueAt = f.db.prepare("SELECT next_at FROM automations").get().next_at;
      f.advance(dueAt - Date.now());
      const occurrence = f.store.enqueueDueAutomation(dueAt);
      const execution = f.store.executeWorkerAutomation(occurrence);
      await reporting;
      assert.equal(f.db.prepare("SELECT state FROM automation_executions WHERE execution_id=?")
        .get(occurrence.executionId).state, "running");
      if (scenario.action === "fail") {
        f.db.prepare("UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE automation_id=?")
          .run("巡检执行失败", created.automationId);
      } else {
        const actionResult = f.store.setAutomationState(chatId, created.automationId, scenario.action);
        assert.match(actionResult, scenario.action === "pause" ? /已暂停/ : /已终止/);
      }
      releaseReport();
      await execution;

      const automation = f.db.prepare("SELECT state,next_at,run_count FROM automations").get();
      assert.equal(automation.state, scenario.expected);
      assert.equal(automation.next_at, null);
      assert.equal(automation.run_count, scenario.final ? 2 : 1);
      if (scenario.expected === "failed") {
        assert.equal(f.db.prepare("SELECT last_error FROM automations").get().last_error, "巡检执行失败");
      }
      assert.equal(f.db.prepare("SELECT state FROM automation_executions WHERE execution_id=?")
        .get(occurrence.executionId).state, "sent");
      if (scenario.expected === "completed") assert.match(f.store.automationList(chatId), /已完成/);
      else if (scenario.expected === "paused") {
        assert.match(f.store.setAutomationState(chatId, created.automationId, "resume"), /已恢复/);
      }
      const healthCount = f.healthRequests.length;
      const messageCount = f.messages.length;
      await f.store.executeWorkerAutomation(occurrence);
      assert.equal(f.healthRequests.length, healthCount);
      assert.equal(f.messages.length, messageCount);
    });
  }
});

test("interrupted report bookkeeping recovers without leaving a completed execution on an active plan", async (t) => {
  const now = 1_800_000_000_000;
  const f = fixture(t);
  const normalized = normalizeToolProposal(urlMonitorProposal(now), now);
  f.store.createAutomation(4_214, chatId, {
    ...normalized, id: crypto.randomUUID(), modelId: "deepseek",
  });
  f.advance(normalized.input.firstAt - now);
  const occurrence = f.store.enqueueDueAutomation(normalized.input.firstAt);
  const originalExec = f.store.sql.exec;
  const injectedFailure = new Error("Simulated interruption while saving the report");
  t.mock.method(f.store.sql, "exec", (query, ...args) => {
    if (query.startsWith("UPDATE automations SET last_result=")) throw injectedFailure;
    return originalExec(query, ...args);
  });
  await assert.rejects(f.store.executeWorkerAutomation(occurrence), injectedFailure);
  assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "running");
  assert.equal(f.db.prepare("SELECT state FROM automations").get().state, "active");
  const messageCount = f.messages.length;
  const healthCount = f.healthRequests.length;

  f.restart();
  await f.store.alarm();
  assert.equal(f.db.prepare("SELECT state FROM automation_executions").get().state, "unknown");
  assert.equal(f.db.prepare("SELECT state FROM automations").get().state, "failed");
  assert.equal(f.messages.length, messageCount, "a report already sent before interruption must not be replayed");
  assert.equal(f.healthRequests.length, healthCount);
});

function automationBatchProposal(now) {
  const at = (minutes) => new Date(now + minutes * 60_000 + 8 * 60 * 60 * 1000)
    .toISOString().slice(0, 19) + "+08:00";
  return {
    tool: "automation_batch",
    summary: "周一任务组合",
    items: [
      { tool: "url_monitor_automation", summary: "巡检网站", input: {
        urls: ["https://status.cloudflare.com/"], first_at: at(10), frequency: "once", weekdays: [], max_runs: 1,
      } },
      { tool: "site_automation", summary: "更新游戏提示", input: {
        prompt: "仅调整现有赛车游戏的操作提示文字。", first_at: at(20), frequency: "once", weekdays: [], max_runs: 1,
      } },
    ],
  };
}

test("automation batch presents all plans and saves them atomically with one confirmation", async (t) => {
  const now = 1_800_000_000_000;
  const batch = automationBatchProposal(now);
  const f = fixture(t, { model: () => modelReply("我列好了两个独立计划，请检查后一次确认。", batch) });
  await f.sendText("帮我安排两个自动任务", 4_301);
  await f.tick();
  await f.tick();
  const pending = JSON.parse(f.chat().proposal);
  assert.equal(pending.toolId, "automation_batch");
  assert.match(f.messages.at(-1).text, /1\. 巡检网站[\s\S]*2\. 更新游戏提示/);
  assert.equal(f.messages.at(-1).reply_markup.inline_keyboard[0][0].text, "✅ 保存并授权全部");
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);

  await f.callback("confirm", pending, 4_302);
  await f.finishEffects();
  const rows = f.db.prepare("SELECT tool_id,confirmation_update_id,summary FROM automations ORDER BY first_at").all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(({ tool_id }) => tool_id), ["url_health_check", "site_edit"]);
  assert.equal(new Set(rows.map(({ confirmation_update_id }) => confirmation_update_id)).size, 2);
  assert.ok(rows.some(({ confirmation_update_id }) => confirmation_update_id === 4_302));
  assert.ok(rows.some(({ confirmation_update_id }) => confirmation_update_id < 0));
  assert.equal(f.dispatches.length, 0);
  assert.equal(f.healthRequests.length, 0);

  await f.callback("confirm", pending, 4_303);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 2,
    "one proposal cannot be consumed twice");
});

test("one batch confirmation preserves project, legacy site, and URL monitor scopes across restart", async (t) => {
  const now = 1_800_000_000_000;
  const batch = automationBatchProposal(now);
  const monitor = batch.items[0];
  batch.items[0] = { tool: "project_automation", summary: "扩展 Worker 接口", input: {
    ...batch.items[1].input, prompt: "新增 Worker 查询接口和测试，不删除文件。", first_at: monitor.input.first_at,
  } };
  batch.items.push({ ...monitor, input: { ...monitor.input,
    first_at: new Date(now + 30 * 60_000 + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + "+08:00" } });
  let assignedRunId = runId;
  const f = fixture(t, { model: () => modelReply("请核对三种任务的范围与时间。", batch),
    dispatch: () => Response.json({ workflow_run_id: assignedRunId++ }) });
  await f.sendText("把这三项任务按计划保存", 4_311);
  await f.tick();
  await f.tick();
  const pending = JSON.parse(f.chat().proposal);
  assert.equal(pending.toolId, "automation_batch");
  assert.match(f.messages.at(-1).text, /完整项目修改[\s\S]*网站修改[\s\S]*只读网址巡检/);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);
  await f.callback("confirm", pending, 4_312);
  await f.finishEffects();
  const plans = f.db.prepare("SELECT tool_id,model_id FROM automations ORDER BY first_at").all();
  assert.deepEqual(plans.map(({ tool_id }) => tool_id), ["project_edit", "site_edit", "url_health_check"]);
  assert.ok(plans.every(({ model_id }) => model_id === "deepseek"));
  assert.equal(f.dispatches.length, 0);
  f.restart();
  await f.tick();
  const projectTask = f.task();
  assert.equal(projectTask.scope, "project_add_modify_v1");
  assert.equal(f.dispatches[0].inputs.scope, "project_add_modify_v1");
  assert.equal(f.dispatches[0].inputs.project_grant, undefined,
    "scheduled project tasks retain their separate automation grant");
  assert.match(f.dispatches[0].inputs.auto_grant, /^[a-f0-9]{64}$/);
  assert.equal((await f.authorizeAutomation({ automationId: projectTask.automation_id })).status, 200);
  await f.report();
  await f.completed("success");
  await f.tick();
  await f.tick();
  const legacyTask = f.db.prepare("SELECT * FROM tasks WHERE task_id<>?").get(projectTask.task_id);
  assert.equal(legacyTask.scope, "site_v1");
  assert.equal(f.dispatches[1].inputs.scope, undefined);
  assert.equal(f.dispatches[1].inputs.project_grant, undefined);
  assert.equal(f.dispatches[1].inputs.model_id, "deepseek");
  assert.match(f.dispatches[1].inputs.auto_grant, /^[a-f0-9]{64}$/);
  assert.equal(f.healthRequests.length, 0);
  f.advance(Date.parse(batch.items[2].input.first_at) - Date.now());
  await f.store.alarm();
  assert.equal(f.healthRequests.length, 1);
  assert.equal(f.dispatches.length, 2);
});

test("a mixed project batch keeps every plan unsaved while dispatch configuration is unavailable", async (t) => {
  for (const env of [{ TASK_RESULT_SECRET: undefined }, { GITHUB_OWNER: "invalid/owner" }, { GITHUB_DISPATCH_TOKEN: "" }]) {
    await t.test(Object.keys(env)[0], async (t) => {
      const batch = automationBatchProposal(1_800_000_000_000);
      batch.items[1] = { ...batch.items[1], tool: "project_automation" };
      const f = fixture(t, { env, model: () => modelReply("请确认完整清单。", batch) });
      await f.sendText("保存这两项计划", 4_321);
      await f.tick();
      await f.tick();
      const pending = JSON.parse(f.chat().proposal);
      await f.callback("confirm", pending, 4_322);
      await f.finishEffects();
      assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, 0);
      assert.equal(JSON.parse(f.chat().proposal).id, pending.id);
      assert.match(f.messages.at(-1).text, /整组计划没有保存/);
      assert.equal(f.dispatches.length, 0);
    });
  }
});

test("automation batch rejects empty, oversized, or partially invalid lists", () => {
  const now = 1_800_000_000_000;
  const batch = automationBatchProposal(now);
  assert.equal(normalizeToolProposal(batch, now).items.length, 2);
  assert.equal(normalizeToolProposal({ ...batch, items: [batch.items[0]] }, now), null);
  assert.equal(normalizeToolProposal({ ...batch, items: [...batch.items, ...batch.items, ...batch.items] }, now), null);
  assert.equal(normalizeToolProposal({ ...batch, items: [batch.items[0], { ...batch.items[1], input: {
    ...batch.items[1].input, first_at: "not-a-date",
  } }] }, now), null);
});

test("automation batch exceeding active-plan capacity saves no partial entries", async (t) => {
  const now = 1_800_000_000_000;
  const batch = automationBatchProposal(now);
  const f2 = fixture(t, { model: () => modelReply("两项计划都已整理，请一次确认。", batch) });
  // Copy active plan pressure into the same fixture so the operation must fail as a whole.
  for (let index = 0; index < 4; index++) {
    const normalized = normalizeToolProposal(urlMonitorProposal(now), now);
    assert.ok(f2.store.createAutomation(5_100 + index, chatId, {
      ...normalized, summary: "现有巡检 " + index, id: crypto.randomUUID(), modelId: "deepseek",
    }));
  }
  await f2.sendText("再安排这两项", 5_200);
  await f2.tick();
  await f2.tick();
  const pending = JSON.parse(f2.chat().proposal);
  const before = f2.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count;
  await f2.callback("confirm", pending, 5_201);
  await f2.finishEffects();
  assert.equal(f2.db.prepare("SELECT COUNT(*) AS count FROM automations").get().count, before);
  assert.equal(JSON.parse(f2.chat().proposal).id, pending.id, "failed batch confirmation keeps the proposal available");
  assert.match(f2.messages.at(-1).text, /整组计划没有保存/);
  assert.equal(f2.dispatches.length, 0);
});

test("model failure notifications preserve the safe reason and retry result", () => {
  const summary = "模型调用失败：模型服务内部错误（server_error；已重试 1 次）。本次未发布，请检查模型服务后重新提交任务。";
  const text = TaskStore.prototype.notification.call({ env: {}, repo: "owner/repo" }, {
    task_model_id: "sol", conclusion: "failure", summary, run_id: 123,
  });
  assert.ok(text.includes(summary));
  assert.match(text, /GitHub Actions 失败/);
});

test("usage callbacks accept the expanded 48-call project budget but reject larger reports", async (t) => {
  const f = fixture(t);
  await f.seedTask();
  const calls = Array.from({ length: 48 }, (_, i) => ({ call_index: i + 1,
    requested_model: "gpt-6.1-sol", response_model: null, outcome: "protocol_error", http_status: 200,
    prompt_tokens: null, completion_tokens: null }));
  assert.equal((await f.reportUsage(calls)).status, 200);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM model_usage").get().count, 48);
  assert.equal((await f.reportUsage([...calls, { ...calls[0], call_index: 49 }])).status, 400);
});

test("project recovery binds the next failed attempt to the same run and never grants duplicate or successful reruns", async (t) => {
  const f = fixture(t);
  f.store.enqueueTask(21_001, chatId, "新增项目功能", "deepseek", "project_add_modify_v1");
  await f.store.schedule(); await f.tick();
  assert.equal((await f.authorizeProject()).status, 200);
  assert.equal((await f.authorizeProject({ attempt: 2 })).status, 409);
  await f.completed("failure");
  f.restart();
  assert.equal((await f.authorizeProject({ workflowRunId: runId + 1, attempt: 2 })).status, 409);
  assert.equal((await f.authorizeProject({ attempt: 3 })).status, 409);
  const claimed = await Promise.all([f.authorizeProject({ attempt: 2 }), f.authorizeProject({ attempt: 2 })]);
  assert.deepEqual(claimed.map((r) => r.status).sort(), [200, 409]);
  assert.equal(f.task().project_authorization_claimed, 2);
  await f.completed("failure", { attempt: 2 });
  assert.equal((await f.authorizeProject({ attempt: 3 })).status, 200);
  assert.equal((await f.authorizeProject({ attempt: 4 })).status, 400);
  assert.equal(f.dispatches.length, 1, "recovery cannot dispatch another task or model selection");
  const completed = fixture(t);
  completed.store.enqueueTask(21_002, chatId, "新增功能", "deepseek", "project_add_modify_v1");
  await completed.store.schedule(); await completed.tick();
  assert.equal((await completed.authorizeProject()).status, 200);
  await completed.completed("success");
  assert.equal((await completed.authorizeProject({ attempt: 2 })).status, 409);
});

test("project recovery authorizes attempt 2 via signed failure report or GitHub attempt API when webhook is delayed", async (t) => {
  // Path A: report-model-failure callback arrived before workflow_run webhook.
  const f1 = fixture(t);
  f1.store.enqueueTask(22_001, chatId, "新增游戏模块", "deepseek", "project_add_modify_v1");
  await f1.store.schedule();
  await f1.tick();
  assert.equal((await f1.authorizeProject()).status, 200);
  const failurePayload = {
    task_id: f1.task().task_id, run_id: runId, run_attempt: 1,
    changed: false, commit_sha: null, summary: "模型调用失败：模型网关暂时不可用（upstream_error；已重试 1 次）。",
  };
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", "fixture-result-signature").update(ts + ".").update(JSON.stringify(failurePayload)).digest("hex");
  const reportRes = await worker.fetch(new Request("https://commander.example/callbacks/task-result", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Task-Timestamp": ts, "X-Task-Signature": "sha256=" + sig },
    body: JSON.stringify(failurePayload),
  }), f1.store.env, { waitUntil() {} });
  assert.equal(reportRes.status, 200);
  assert.equal((await f1.authorizeProject({ attempt: 2 })).status, 200);
  assert.equal(f1.task().project_authorization_claimed, 2);

  // Path B: Neither callback nor webhook arrived (e.g. job timeout), fallback queries GitHub attempt 1 API.
  const f2 = fixture(t, {
    health: (url) => {
      if (url.hostname === "api.github.com" && url.pathname.endsWith("/actions/runs/" + runId + "/attempts/1")) {
        return Response.json({ id: runId, run_attempt: 1, status: "completed", conclusion: "timed_out" });
      }
      return new Response(null, { status: 404 });
    },
  });
  f2.store.enqueueTask(22_002, chatId, "新增大型项目模块", "deepseek", "project_add_modify_v1");
  await f2.store.schedule();
  await f2.tick();
  assert.equal((await f2.authorizeProject()).status, 200);
  assert.equal((await f2.authorizeProject({ attempt: 2 })).status, 200);
  assert.equal(f2.task().project_authorization_claimed, 2);
});

test("GitHub dispatch recovers from transient 429/503 without double-running and notifies when immediate reconcile exhausts", async (t) => {
  let dispatchCalls = 0;
  const fRetry = fixture(t, {
    dispatch: () => {
      dispatchCalls++;
      if (dispatchCalls === 1) return new Response(null, { status: 429, headers: { "Retry-After": "5" } });
      if (dispatchCalls === 2) return new Response(null, { status: 503 });
      return Response.json({ workflow_run_id: runId });
    },
    runs: () => Response.json({ workflow_runs: [] }),
  });
  await fRetry.seedTask(22_101);
  await fRetry.tick(); // 429 -> re-queued with prompt preserved
  assert.equal(fRetry.task().dispatch_state, "queued");
  assert.equal(fRetry.task().dispatch_retries, 1);
  await fRetry.tick(); // 503 -> checking with prompt retained for 1 reconciled retry
  assert.equal(fRetry.task().dispatch_state, "checking");
  await fRetry.tick(); // reconcile confirms 0 runs on GitHub -> re-queued
  assert.equal(fRetry.task().dispatch_state, "queued");
  await fRetry.tick(); // 200 -> bound!
  assert.equal(fRetry.task().dispatch_state, "dispatched");
  assert.equal(fRetry.task().run_id, runId);
  assert.equal(fRetry.task().prompt, null);

  // Ambiguous timeout where GitHub never shows a run must notify the user on immediate tasks too.
  const fUnknown = fixture(t, {
    dispatch: () => { throw new Error("network dropped"); },
    runs: () => Response.json({ workflow_runs: [] }),
  });
  await fUnknown.seedTask(22_102);
  await fUnknown.tick(); // initial dispatch throws -> checking
  for (let i = 0; i < 5; i++) await fUnknown.tick(); // 5 reconcile lookups
  assert.equal(fUnknown.task().dispatch_state, "unknown");
  await fUnknown.tick(); // sends notification
  assert.ok(fUnknown.messages.some((m) => m.text.includes("派发结果超时无法核实")));
});

test("fenced JSON replies, deceptive invalid-proposal warnings, and anti-compression verbatim spec rescue work end-to-end", async (t) => {
  const detailedSpec = [
    "【目标与路径】新增网页小游戏 `games/crystal-forge.html`，样式 `css/crystal-forge.css`，纯规则核心 `js/crystal-forge-core.mjs`，控制器 `js/crystal-forge.js`，测试 `tests/crystal-forge.test.mjs`。",
    "【精确状态与公式】初始温度 temp=2，能量 energy=5，共 8 回合，总分 score=0。锻打要求 energy>=2，先令 score += temp * 3，再令 energy -= 2，最后 temp = Math.max(1, temp - 1)。演算基准：(4,6,0,1) -> (3,4,12,2) -> (2,2,21,3)。",
    "【交互与边界】包含开始、暂停/继续、重开；支持 F/H 快捷键（输入框聚焦时不拦截）与 390px 触屏大按钮。",
  ].join("\n");

  let callNum = 0;
  const f = fixture(t, {
    model: () => {
      callNum++;
      if (callNum === 1) {
        // Model returns fenced JSON and lazily compresses the user's 260+ char spec into 24 chars!
        const lazy = {
          reply: "我整理了锻造小游戏提案，确认后开始执行。",
          proposal: { tool: "project_edit", summary: "新增水晶锻造游戏", input: { prompt: "新增水晶锻造网页小游戏并接入首页。" } },
        };
        return modelContent("```json\n" + JSON.stringify(lazy) + "\n```");
      }
      // Second turn: model returns an invalid proposal (empty prompt) while claiming a button exists.
      return modelContent(JSON.stringify({
        reply: "提案已准备好，请点击下方确认按钮立即推送！",
        proposal: { tool: "project_edit", summary: "坏提案", input: { prompt: "" } },
      }));
    },
  });
  t.mock.method(console, "warn", () => {});

  await f.sendText(detailedSpec, 22_201);
  await f.tick();
  await f.tick();
  const savedDraft = JSON.parse(f.chat().proposal);
  assert.equal(savedDraft.toolId, "project_edit");
  assert.ok(savedDraft.input.prompt.includes("演算基准：(4,6,0,1) -> (3,4,12,2) -> (2,2,21,3)"),
    "lazy LLM summary must automatically retain the user's verbatim rigorous specification");
  await f.callback("confirm", savedDraft, 22_202);
  await f.finishEffects();
  assert.ok(f.task().prompt.includes("games/crystal-forge.html"));
  assert.ok(f.task().prompt.includes("score += temp * 3"));

  await f.sendText("再来一个无效测试", 22_203);
  // The confirmed task's dispatch alarms interleave with chat processing; tick until the reply is delivered.
  const warned = () => f.messages.find((m) => /未附上确认按钮/.test(m.text ?? ""));
  for (let i = 0; i < 12 && !warned() && f.hasAlarm(); i++) await f.tick();
  assert.ok(warned(), "invalid proposal with a button claim must carry an explicit no-button notice");
  assert.equal(warned().reply_markup, undefined);
});

test("long >3000-char verbatim specification survives a turn-2 text confirmation re-proposal without truncation", async (t) => {
  const longSpec = "【目标与路径】新增 `tools/ledger.html` 与 `js/ledger-core.mjs`。\n" +
    Array.from({ length: 120 }, (_, i) => `规则条款 ${i + 1}：录入金额必须按分存储并保持收支流水平衡。`).join("\n") +
    "\n【黄金样例】收 100、支 35 => 结余 65（TAIL_MARKER_99）。";
  assert.ok(longSpec.length > 3100);

  let turn = 0;
  const f = fixture(t, {
    model: () => {
      turn++;
      // Both turn 1 and turn 2 ("确认") return the same <=3000-char summary prompt in proposal.input.prompt.
      return modelContent(JSON.stringify({
        reply: turn === 1 ? "已整理超长规范提案，请确认。" : "请点击下方新确认按钮开始执行。",
        proposal: { tool: "project_edit", summary: "新增记账工具", input: { prompt: "新增 tools/ledger.html 与 js/ledger-core.mjs 记账工具。" } },
      }));
    },
  });

  await f.sendText(longSpec, 22_301);
  await f.tick();
  await f.tick();
  const firstDraft = JSON.parse(f.chat().proposal);
  assert.ok(firstDraft.fullPrompt?.includes("TAIL_MARKER_99"));

  // User types plain text "确认" instead of clicking the first button; model re-issues the proposal.
  await f.sendText("确认", 22_302);
  await f.tick();
  await f.tick();
  const secondDraft = JSON.parse(f.chat().proposal);
  assert.ok(secondDraft.fullPrompt?.includes("TAIL_MARKER_99"), "re-issued confirmation proposal must retain fullPrompt");

  await f.callback("confirm", secondDraft, 22_303);
  await f.finishEffects();
  assert.ok(f.task().prompt.includes("TAIL_MARKER_99"));
});

test("interactive project_edit supports preview/<id> branches, multi-turn refinement, failure rollback to previous round, one-click merge and discard", async (t) => {
  const deletedRefs = [];
  let turn = 0;
  let capturedRound2Context = null;
  const f = fixture(t, {
    env: { SITE_URL: "https://midnight-arcade.pages.dev" },
    model: (payload) => {
      turn++;
      const userContent = JSON.parse(payload.messages.at(-1).content);
      if (turn === 2) capturedRound2Context = userContent.systemContext;
      const prompts = [
        "新增记账工具页 tools/ledger.html 与核心逻辑 js/ledger-core.mjs。",
        "在当前记账工具上新增环形图百分比标签与按月导出。",
        "尝试第三轮激进重构。",
      ];
      return modelContent(JSON.stringify({
        reply: "已整理第 " + turn + " 轮提案，确认后执行。",
        proposal: { tool: "project_edit", summary: "记账工具第 " + turn + " 轮", input: { prompt: prompts[turn - 1] ?? prompts[0] } },
      }));
    },
    health: (url, init) => {
      if (url.hostname === "api.github.com" && init?.method === "DELETE" && url.pathname.includes("/git/refs/heads/preview/")) {
        deletedRefs.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });

  // --- Round 1: Initial preview creation ---
  await f.sendText("做一个记账小工具页", 23_001);
  await f.tick();
  await f.tick();
  const draft1 = JSON.parse(f.chat().proposal);
  assert.equal(draft1.previewBranch, undefined);
  await f.callback("confirm", draft1, 23_002);
  await f.finishEffects();
  const task1 = f.task();
  await f.tick(); // dispatches task 1
  assert.equal(f.dispatches[0].inputs.preview_branch, undefined, "round 1 branches from main");

  const previewBranch = "preview/" + task1.task_id;
  const commit1 = "1".repeat(40);
  const mainBase = "a".repeat(40);
  const sendPreviewReady = async ({ taskId, sourceRunId, previewCommit, files, summary }) => {
    const body = JSON.stringify({
      task_id: taskId,
      source_run_id: sourceRunId,
      source_attempt: 1,
      artifact_id: 0,
      base_commit: mainBase,
      summary,
      preview: "tools/ledger.html | 42 +++",
      files,
      scope: "project_add_modify_v1",
      preview_branch: previewBranch,
      preview_commit: previewCommit,
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", "fixture-result-signature").update(ts + ".").update(body).digest("hex");
    return worker.fetch(new Request("https://commander.example/callbacks/review-ready", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Task-Timestamp": ts, "X-Task-Signature": "sha256=" + sig },
      body,
    }), f.store.env, { waitUntil() {} });
  };

  const res1 = await sendPreviewReady({
    taskId: task1.task_id,
    sourceRunId: runId,
    previewCommit: commit1,
    files: ["tools/ledger.html", "js/ledger-core.mjs", "tests/ledger.test.mjs"],
    summary: "完成记账工具首版",
  });
  assert.equal(res1.status, 200);
  const card1 = f.messages.at(-1);
  assert.match(card1.text, /项目预览分支已就绪（第 1 轮）/);
  assert.match(card1.text, /\.midnight-arcade\.pages\.dev\//);
  assert.equal(card1.reply_markup.inline_keyboard[0][0].text, "✅ 合并上线");
  assert.equal(card1.reply_markup.inline_keyboard[0][1].text, "🗑️ 放弃预览");

  // --- Round 2: Multi-turn chat refinement automatically chains onto preview/<task1> ---
  await f.sendText("给环形图加上百分比标签", 23_003);
  await f.tick();
  await f.tick();
  assert.equal(capturedRound2Context?.activePreview?.branch, previewBranch);
  assert.equal(capturedRound2Context?.activePreview?.round, 1);
  assert.match(f.messages.at(-1).text, new RegExp("基于预览分支 " + previewBranch + " 叠加第 2 轮修改"));

  const draft2 = JSON.parse(f.chat().proposal);
  assert.equal(draft2.previewBranch, previewBranch);
  await f.callback("confirm", draft2, 23_004);
  await f.finishEffects();

  const tasksAfter2 = f.db.prepare("SELECT * FROM tasks ORDER BY created_at").all();
  const task2 = tasksAfter2[1];
  assert.equal(task2.preview_branch, previewBranch);
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(task1.task_id).state, "superseded");

  await f.tick(); // dispatches task 2 (note: mock dispatch binds runId unless distinct; check inputs!)
  const dispatch2 = f.dispatches.at(-1).inputs;
  assert.equal(dispatch2.preview_branch, previewBranch);
  const expectedV2Grant = createHmac("sha256", "fixture-result-signature")
    .update("project-confirmation-v2\n")
    .update(JSON.stringify([task2.task_id, "deepseek", draft2.input.prompt, "project_add_modify_v1", previewBranch]))
    .digest("hex");
  assert.equal(dispatch2.project_grant, expectedV2Grant);

  // Bind a distinct run_id for task2 so it can report review-ready cleanly.
  const runId2 = runId + 10;
  f.db.prepare("UPDATE tasks SET run_id=?,dispatch_state='dispatched',dispatch_due_at=NULL WHERE task_id=?").run(runId2, task2.task_id);
  const commit2 = "2".repeat(40);
  const res2 = await sendPreviewReady({
    taskId: task2.task_id,
    sourceRunId: runId2,
    previewCommit: commit2,
    files: ["tools/ledger.html", "js/ledger-core.mjs"],
    summary: "完成环形图百分比标签",
  });
  assert.equal(res2.status, 200);
  assert.match(f.messages.at(-1).text, /项目预览分支已就绪（第 2 轮）/);

  // --- Round 3 fails in CI -> Round 2 pending preview is automatically restored! ---
  await f.sendText("尝试第三轮激进重构", 23_005);
  for (let i = 0; i < 6 && !JSON.parse(f.chat().proposal || "null")?.messageId && f.hasAlarm(); i++) await f.tick();
  const draft3 = JSON.parse(f.chat().proposal);
  await f.callback("confirm", draft3, 23_006);
  await f.finishEffects();
  const task3 = f.db.prepare("SELECT * FROM tasks ORDER BY created_at").all()[2];
  const runId3 = runId + 20;
  f.db.prepare("UPDATE tasks SET run_id=?,dispatch_state='dispatched',dispatch_due_at=NULL WHERE task_id=?").run(runId3, task3.task_id);
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(task2.task_id).state, "superseded");
  await f.completed("failure", { resultRunId: runId3, title: "Telegram " + task3.task_id });
  assert.equal(f.db.prepare("SELECT state FROM site_reviews WHERE task_id=?").get(task2.task_id).state, "pending",
    "a failed refinement attempt must restore the last verified preview round");

  // --- One-Click Merge via /mergepreview dispatches publish-evolve.yml with preview_branch & preview_commit ---
  const mergeReply = await (await f.sendText("/mergepreview", 23_007)).json();
  assert.match(mergeReply.text, /已确认合并预览分支/);
  for (let i = 0; i < 6 && !f.dispatchPaths.some((p) => p.includes("publish-evolve.yml")) && f.hasAlarm(); i++) await f.tick();
  const publishDispatch = f.dispatches.at(-1).inputs;
  assert.equal(publishDispatch.scope, "project_add_modify_v1");
  assert.equal(publishDispatch.preview_branch, previewBranch);
  assert.equal(publishDispatch.preview_commit, commit2);
  assert.equal(publishDispatch.base_commit, mainBase);

  // Also verify /discardpreview deletes the remote branch on a fresh preview.
  const task4Id = crypto.randomUUID();
  const branch4 = "preview/" + task4Id;
  const runId4 = runId + 40;
  f.db.prepare("INSERT INTO tasks (task_id,chat_id,update_id,created_at,model_id,scope,run_id,dispatch_state) VALUES (?,?,?,?,?,'project_add_modify_v1',?,'dispatched')")
    .run(task4Id, chatId, 23_090, Date.now(), "deepseek", runId4);
  f.db.prepare("INSERT INTO site_reviews (task_id,chat_id,review_id,source_run_id,source_attempt,artifact_id,base_commit,summary,preview,files,state,created_at,expires_at,scope,preview_branch,preview_commit,preview_round) VALUES (?,?,?, ?,1,0,?,'测试放弃','diff','[\"docs/a.md\"]','pending',?,?,'project_add_modify_v1',?,?,1)")
    .run(task4Id, chatId, crypto.randomUUID(), runId4, mainBase, Date.now(), Date.now() + 60_000, branch4, "4".repeat(40));
  const discardReply = await (await f.sendText("/discardpreview", 23_091)).json();
  assert.match(discardReply.text, /已放弃预览分支/);
  assert.ok(deletedRefs.some((p) => p.endsWith("/git/refs/heads/" + branch4)));
});

test("pitfall memory records allowlisted categories via /callbacks/model-usage, surfaces hotspots to chat context, and injects pitfall_hints on matching project dispatches", async (t) => {
  let capturedContext = null;
  const f = fixture(t, {
    model: (payload) => {
      const userContent = JSON.parse(payload.messages.at(-1).content);
      capturedContext = userContent.systemContext;
      return modelContent(JSON.stringify({
        reply: "已整理声呐小游戏提案，确认后执行。",
        proposal: { tool: "project_edit", summary: "新增声呐探宝游戏", input: { prompt: "新增一款深海声呐探宝小游戏 games/sonar.html。" } },
      }));
    },
  });

  await f.seedTask(24_001);
  const sampleCalls = [{
    call_index: 1, requested_model: "gpt-6.1-sol", response_model: "gpt-6.1-sol",
    outcome: "received", http_status: 200, prompt_tokens: 500, completion_tokens: 200,
  }];

  // Unallowlisted category or raw code string must fail closed with HTTP 400.
  const badRes = await f.reportUsage(sampleCalls, {
    pitfalls: [{ deliverable: "game", category: "raw_source_leak_attempt", repaired: false }],
  });
  assert.equal(badRes.status, 400);

  // Allowlisted pitfall events persist cleanly without storing prompts or code.
  const okRes = await f.reportUsage(sampleCalls, {
    pitfalls: [
      { deliverable: "game", category: "dom_binding_mismatch", repaired: true },
      { deliverable: "game", category: "zero_size_canvas", repaired: false },
    ],
  });
  assert.equal(okRes.status, 200);
  await f.reportUsage(sampleCalls, {
    resultRunId: runId + 1,
    pitfalls: [{ deliverable: "game", category: "dom_binding_mismatch", repaired: true }],
  });

  const stats = f.db.prepare("SELECT deliverable, category, hits, repaired_hits FROM pitfall_stats ORDER BY hits DESC").all()
    .map((row) => ({ ...row }));
  assert.deepEqual(stats, [
    { deliverable: "game", category: "dom_binding_mismatch", hits: 2, repaired_hits: 2 },
    { deliverable: "game", category: "zero_size_canvas", hits: 1, repaired_hits: 0 },
  ]);

  // Next chat turn receives pitfallHotspots in systemContext, and dispatch forwards matching pitfall_hints!
  await f.sendText("帮我做一个声呐探宝小游戏", 24_002);
  for (let i = 0; i < 8 && !JSON.parse(f.chat()?.proposal || "null")?.messageId && f.hasAlarm(); i++) await f.tick();
  assert.equal(capturedContext?.pitfallHotspots?.[0]?.category, "dom_binding_mismatch");
  assert.equal(capturedContext?.pitfallHotspots?.[0]?.hits, 2);

  const draft = JSON.parse(f.chat().proposal);
  await f.callback("confirm", draft, 24_003);
  await f.finishEffects();
  for (let i = 0; i < 8 && !f.dispatches.some((d) => d.inputs.scope === "project_add_modify_v1") && f.hasAlarm(); i++) await f.tick();
  const projectDispatch = f.dispatches.find((d) => d.inputs.scope === "project_add_modify_v1").inputs;
  assert.deepEqual(JSON.parse(projectDispatch.pitfall_hints), ["dom_binding_mismatch", "zero_size_canvas"]);
});
