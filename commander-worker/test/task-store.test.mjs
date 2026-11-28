import assert from "node:assert/strict";
import { createHmac, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import worker from "../src/index.mjs";
import { TaskStore } from "../src/task-store.mjs";

const chatId = 12345678;
const runId = 45678901;
const commit = "a".repeat(40);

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
  const lookups = [];
  const messages = [];
  const env = {
    GITHUB_OWNER: "test-owner",
    GITHUB_REPO: "test-repo",
    GITHUB_DISPATCH_TOKEN: "fixture-dispatch",
    TELEGRAM_WEBHOOK_SECRET: "fixture-telegram-header",
    ALLOWED_TG_ID: String(chatId),
    TELEGRAM_BOT_TOKEN: "fixture-telegram",
    TASK_RESULT_SECRET: "fixture-result-signature",
    GITHUB_WEBHOOK_SECRET: "fixture-webhook-signature",
    SITE_URL: "https://xingxi.ggff.net/",
    TASK_STORE: {
      getByName: (name) => {
        assert.equal(name, "midnight-arcade");
        return { fetch: (url, init) => store.fetch(new Request(url, init)) };
      },
    },
  };
  let store = new TaskStore({ storage }, env);

  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(init.redirect, "manual");
    if (url.hostname === "api.github.com" && url.pathname.endsWith("/dispatches")) {
      dispatches.push(JSON.parse(init.body));
      if (options.dispatch) return options.dispatch();
      return Response.json({ workflow_run_id: runId });
    }
    if (url.hostname === "api.github.com" && url.pathname.endsWith("/runs")) {
      lookups.push(url);
      return Response.json({
        workflow_runs: [{ id: runId, display_title: "Telegram " + task().task_id }],
      });
    }
    assert.equal(url.hostname, "api.telegram.org");
    assert.ok(url.pathname.endsWith("/sendMessage"));
    messages.push(JSON.parse(init.body));
    if (options.telegram) return options.telegram();
    return Response.json({ ok: true });
  });

  const task = () => db.prepare("SELECT * FROM tasks LIMIT 1").get();
  const run = () => db.prepare("SELECT * FROM runs ORDER BY attempt DESC LIMIT 1").get();
  function request(path, payload, headers = {}) {
    return worker.fetch(new Request("https://commander.example" + path, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    }), env);
  }
  function telegram(updateId = 100, senderId = chatId, secret = env.TELEGRAM_WEBHOOK_SECRET) {
    return request("/telegram", {
      update_id: updateId,
      message: { from: { id: senderId }, chat: { id: chatId, type: "private" }, text: "修改首页" },
    }, { "X-Telegram-Bot-Api-Secret-Token": secret });
  }
  function report(changed = true, { secret = env.TASK_RESULT_SECRET, timestamp } = {}) {
    const payload = {
      task_id: task().task_id, run_id: runId, run_attempt: 1, changed,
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
  function completed(conclusion, { attempt = 1, secret = env.GITHUB_WEBHOOK_SECRET, repo } = {}) {
    const payload = {
      action: "completed",
      repository: { full_name: repo ?? env.GITHUB_OWNER + "/" + env.GITHUB_REPO },
      workflow: { path: ".github/workflows/evolve.yml" },
      workflow_run: {
        id: runId, run_attempt: attempt, head_branch: "main", event: "workflow_dispatch",
        display_title: "Telegram " + task().task_id, conclusion,
      },
    };
    const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
    return request("/callbacks/github", payload, {
      "X-GitHub-Event": "workflow_run",
      "X-Hub-Signature-256": "sha256=" + signature,
    });
  }
  async function tick() {
    assert.notEqual(alarmAt, undefined, "no wakeup is scheduled");
    now = Math.max(now, alarmAt);
    alarmAt = undefined;
    await store.alarm();
  }

  return {
    db, task, run, telegram, report, completed, tick, dispatches, lookups, messages,
    restart: () => { store = new TaskStore({ storage }, env); },
    hasAlarm: () => alarmAt !== undefined,
  };
}

test("Telegram redelivery creates one persisted task and dispatches once across restarts", async (t) => {
  const f = fixture(t);
  assert.equal((await f.telegram(100, chatId, "bad-secret")).status, 401);
  assert.deepEqual(await (await f.telegram(100, chatId + 1)).json(), { ok: true, ignored: true });
  const responses = await Promise.all([f.telegram(), f.telegram()]);
  assert.deepEqual(responses.map((response) => response.status), [202, 202]);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS total FROM tasks").get().total, 1);
  assert.equal(f.dispatches.length, 0);

  f.restart();
  await f.tick();
  assert.deepEqual(f.dispatches, [{ ref: "main", inputs: { prompt: "修改首页", task_id: f.task().task_id } }]);
  assert.equal(f.task().run_id, runId);
  assert.equal(f.task().prompt, null);
  await f.telegram();
  assert.equal(f.dispatches.length, 1);
});

test("signed result is stored silently and duplicate completion sends one receipt", async (t) => {
  const f = fixture(t);
  await f.telegram();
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
  await f.telegram();
  await f.tick();
  await f.completed("success");
  await f.report(false);
  assert.equal(f.messages.length, 0);
  await f.tick();
  assert.match(f.messages[0].text, /本次无改动/);
});

test("success with a missing report uses the run link and does not claim a push", async (t) => {
  const f = fixture(t);
  await f.telegram();
  await f.tick();
  await f.completed("success");
  await f.tick();
  assert.match(f.messages[0].text, /摘要暂不可用/);
  assert.match(f.messages[0].text, /actions\/runs\/45678901/);
  assert.doesNotMatch(f.messages[0].text, /代码已推送/);
});

test("failure and cancellation are reported separately for later run attempts", async (t) => {
  const f = fixture(t);
  await f.telegram();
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
  await f.telegram();
  await f.tick();
  assert.equal(f.task().dispatch_state, "checking");
  await f.telegram();
  f.restart();
  await f.tick();
  assert.equal(f.dispatches.length, 1);
  assert.equal(f.lookups.length, 1);
  assert.equal(f.task().run_id, runId);
  assert.equal(f.task().dispatch_state, "dispatched");
});

test("an official webhook can bind the run while dispatch reconciliation is pending", async (t) => {
  const f = fixture(t, { dispatch: () => new Response(null, { status: 204 }) });
  await f.telegram();
  await f.tick();
  await f.completed("cancelled");
  await f.tick();
  assert.equal(f.task().run_id, runId);
  assert.equal(f.lookups.length, 0);
  assert.equal(f.messages.length, 1);
});

test("a Telegram timeout is recorded without resending an ambiguous notification", async (t) => {
  const f = fixture(t, { telegram: () => { throw new Error("simulated timeout"); } });
  await f.telegram();
  await f.tick();
  await f.completed("failure");
  await f.tick();
  await f.completed("failure");
  assert.equal(f.messages.length, 1);
  assert.equal(f.run().notify_state, "uncertain");
  assert.equal(f.hasAlarm(), false);
});
