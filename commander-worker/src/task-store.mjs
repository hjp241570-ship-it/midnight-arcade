import { Conversation } from "./conversation.mjs";
import { ImageTasks } from "./image-tasks.mjs";

const workflowPath = "/actions/workflows/evolve.yml";
const dispatchTimeoutMs = 8_000;
const reconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];
const resultGraceMs = 5_000;
const terminalTaskRetentionMs = 90 * 24 * 60 * 60 * 1000;
const terminalCleanupBatchSize = 100;

export function validTaskId(value) {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export function taskIdFromRunName(name) {
  const taskId = typeof name === "string" && name.startsWith("Telegram ") ? name.slice(9) : null;
  return validTaskId(taskId) ? taskId : null;
}

export class TaskStore {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.env = env;
    this.repo = env.GITHUB_OWNER + "/" + env.GITHUB_REPO;

    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS tasks (" +
      "task_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, update_id INTEGER NOT NULL UNIQUE, " +
      "created_at INTEGER NOT NULL, prompt TEXT, run_id INTEGER UNIQUE, " +
      "dispatch_state TEXT NOT NULL, dispatch_due_at INTEGER, checks INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS runs (" +
      "task_id TEXT NOT NULL REFERENCES tasks(task_id), run_id INTEGER, attempt INTEGER NOT NULL, " +
      "conclusion TEXT, changed INTEGER, commit_sha TEXT, summary TEXT, " +
      "notify_state TEXT, notify_due_at INTEGER, notify_tries INTEGER NOT NULL DEFAULT 0, " +
      "PRIMARY KEY (task_id, attempt), UNIQUE (run_id, attempt))",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_due ON tasks(dispatch_due_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_retention ON tasks(created_at, dispatch_state)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS runs_due ON runs(notify_due_at)");
    this.images = new ImageTasks(this);
    this.conversation = new Conversation(this);
  }

  first(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  async fetch(request) {
    if (new URL(request.url).pathname.startsWith("/bridge/images/")) return this.images.fetch(request);
    const data = await request.json();
    this.storage.transactionSync(() => this.cleanupTerminalTasks());
    switch (new URL(request.url).pathname) {
      case "/telegram-update": {
        const result = this.storage.transactionSync(() => this.conversation.receive(data));
        await this.schedule();
        return Response.json(result);
      }
      case "/result":
        this.storage.transactionSync(() => this.recordResult(data));
        return Response.json({ ok: true });
      case "/completed":
        this.storage.transactionSync(() => this.recordCompletion(data));
        await this.schedule();
        return Response.json({ ok: true });
      default:
        return new Response(null, { status: 404 });
    }
  }

  enqueueTask(updateId, chatId, prompt) {
    return this.first(
      "INSERT INTO tasks (task_id, chat_id, update_id, created_at, prompt, dispatch_state, dispatch_due_at) " +
      "VALUES (?, ?, ?, ?, ?, 'queued', ?) ON CONFLICT(update_id) DO NOTHING RETURNING task_id",
      crypto.randomUUID(), chatId, updateId, Date.now(), prompt, Date.now(),
    );
  }

  cleanupTerminalTasks(now = Date.now()) {
    const cutoff = now - terminalTaskRetentionMs;
    const candidates = this.sql.exec(
      "SELECT t.task_id FROM tasks t WHERE t.created_at < ? " +
      "AND t.dispatch_state IN ('dispatched', 'failed') " +
      "AND EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.task_id) " +
      "AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.task_id = t.task_id AND (" +
      "r.conclusion IS NULL OR r.notify_state IS NULL OR " +
      "r.notify_state NOT IN ('sent', 'failed', 'uncertain') OR r.notify_due_at IS NOT NULL)) " +
      "ORDER BY t.created_at LIMIT ?", cutoff, terminalCleanupBatchSize,
    ).toArray();
    for (const { task_id: taskId } of candidates) {
      this.sql.exec("DELETE FROM runs WHERE task_id = ?", taskId);
      this.sql.exec("DELETE FROM tasks WHERE task_id = ? AND created_at < ?", taskId, cutoff);
    }
    if (candidates.length) console.log("Pruned terminal GitHub task history", candidates.length);
    return candidates.length;
  }

  async schedule() {
    const { next: taskDue } = this.first(
      "SELECT MIN(due_at) AS next FROM (" +
      "SELECT MIN(dispatch_due_at) AS due_at FROM tasks UNION ALL SELECT MIN(notify_due_at) FROM runs)",
    );
    const next = Math.min(taskDue ?? Infinity, this.conversation.head()?.due_at ?? Infinity, this.images.nextDue() ?? Infinity);
    if (!Number.isFinite(next)) return;

    const desired = Math.max(Date.now() + 10, next);
    const scheduled = await this.storage.getAlarm();
    if (scheduled === null || desired < scheduled) await this.storage.setAlarm(desired);
  }

  bindRun(taskId, runId) {
    const owner = this.first("SELECT task_id FROM tasks WHERE run_id = ?", runId);
    if (owner) return !taskId || owner.task_id === taskId ? owner.task_id : null;
    if (!taskId) return null;

    const assigned = this.first(
      "UPDATE tasks SET run_id = ?, dispatch_state = 'dispatched', dispatch_due_at = NULL " +
      "WHERE task_id = ? AND run_id IS NULL AND dispatch_state IN ('checking', 'unknown') RETURNING task_id",
      runId, taskId,
    );
    return assigned?.task_id ?? null;
  }

  recordResult({ taskId, runId, attempt, changed, sha, summary }) {
    if (!this.bindRun(taskId, runId)) return;

    // The reporting job contributes metadata only. Completion owns notification scheduling.
    this.sql.exec(
      "INSERT INTO runs (task_id, run_id, attempt, changed, commit_sha, summary) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(task_id, attempt) DO UPDATE SET changed = excluded.changed, " +
      "commit_sha = excluded.commit_sha, summary = excluded.summary WHERE runs.changed IS NULL",
      taskId, runId, attempt, Number(changed), sha, summary,
    );
  }

  recordCompletion({ taskId, runId, attempt, conclusion }) {
    const matchedTask = this.bindRun(taskId, runId);
    if (!matchedTask) return;

    const due = Date.now() + (conclusion === "success" ? resultGraceMs : 0);
    this.sql.exec(
      "INSERT INTO runs (task_id, run_id, attempt, conclusion, notify_state, notify_due_at) " +
      "VALUES (?, ?, ?, ?, 'queued', ?) ON CONFLICT(task_id, attempt) DO UPDATE SET " +
      "conclusion = excluded.conclusion, notify_state = excluded.notify_state, " +
      "notify_due_at = CASE WHEN runs.changed IS NULL THEN excluded.notify_due_at ELSE ? END " +
      "WHERE runs.conclusion IS NULL",
      matchedTask, runId, attempt, conclusion, due, Date.now(),
    );
  }

  githubRequest(path, init = {}) {
    return fetch("https://api.github.com/repos/" + this.repo + workflowPath + path, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + this.env.GITHUB_DISPATCH_TOKEN,
        "Content-Type": "application/json",
        "User-Agent": "midnight-arcade-commander",
        "X-GitHub-Api-Version": "2026-03-10",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(dispatchTimeoutMs),
    });
  }

  async dispatch(task) {
    // Persist the ambiguous state before POST. A crash here must lead to a lookup, never another POST.
    this.sql.exec(
      "UPDATE tasks SET dispatch_state = 'checking', prompt = NULL, dispatch_due_at = ? WHERE task_id = ?",
      Date.now() + dispatchTimeoutMs + reconcileDelaysMs[0], task.task_id,
    );
    await this.schedule();

    let response;
    try {
      response = await this.githubRequest("/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: { prompt: task.prompt, task_id: task.task_id } }),
      });
    } catch {
      return; // The scheduled lookup handles an unknown POST outcome.
    }

    if (response.ok) {
      const info = await response.json().catch(() => null);
      if (Number.isSafeInteger(info?.workflow_run_id) && info.workflow_run_id > 0) {
        this.storage.transactionSync(() => this.bindRun(task.task_id, info.workflow_run_id));
      }
    } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      this.storage.transactionSync(() => {
        const failed = this.first(
          "UPDATE tasks SET dispatch_state = 'failed', dispatch_due_at = NULL " +
          "WHERE task_id = ? AND dispatch_state = 'checking' RETURNING task_id", task.task_id,
        );
        if (failed) {
          this.sql.exec(
            "INSERT INTO runs (task_id, attempt, conclusion, summary, notify_state, notify_due_at) " +
            "VALUES (?, 0, 'dispatch_failed', ?, 'queued', ?)",
            task.task_id, "HTTP " + response.status, Date.now(),
          );
        }
      });
    }
  }

  async reconcile(task) {
    const delay = reconcileDelaysMs[Math.min(task.checks + 1, reconcileDelaysMs.length - 1)];
    this.sql.exec(
      "UPDATE tasks SET checks = checks + 1, dispatch_due_at = ? WHERE task_id = ?",
      Date.now() + dispatchTimeoutMs + delay, task.task_id,
    );
    await this.schedule();

    // Request only the recent main-branch dispatches and require an exact run name.
    const query = new URLSearchParams({
      branch: "main",
      event: "workflow_dispatch",
      created: ">=" + new Date(task.created_at - 60_000).toISOString().slice(0, 19) + "Z",
      per_page: "100",
    });
    let matches = [];
    try {
      const response = await this.githubRequest("/runs?" + query);
      if (response.ok) {
        const { workflow_runs: runs } = await response.json();
        if (Array.isArray(runs)) {
          matches = runs.filter((run) => taskIdFromRunName(run.display_title) === task.task_id &&
            Number.isSafeInteger(run.id) && run.id > 0);
        }
      }
    } catch {
      // The next alarm retries the lookup only.
    }

    if (matches.length === 1) {
      this.storage.transactionSync(() => this.bindRun(task.task_id, matches[0].id));
    } else if (task.checks + 1 >= reconcileDelaysMs.length) {
      const unresolved = this.first(
        "UPDATE tasks SET dispatch_state = 'unknown', dispatch_due_at = NULL " +
        "WHERE task_id = ? AND dispatch_state = 'checking' RETURNING task_id", task.task_id,
      );
      if (unresolved) console.warn("Could not reconcile GitHub dispatch for task", task.task_id);
    }
  }

  notification(run) {
    const runUrl = "https://github.com/" + this.repo + "/actions/runs/" + run.run_id;
    if (run.conclusion === "dispatch_failed") return "GitHub 派发失败（" + run.summary + "）。";
    if (run.conclusion === "success") {
      if (run.changed === 0) return "本次无改动。\n运行记录：" + runUrl;
      if (run.changed === 1) {
        return "代码已推送，通常约 20–30 秒生效。\n" +
          (run.summary || "摘要暂不可用") + "\n站点：" + this.env.SITE_URL +
          "\n提交：" + run.commit_sha.slice(0, 12) + "\n运行记录：" + runUrl;
      }
      return "GitHub Actions 已成功，改动摘要暂不可用。\n运行记录：" + runUrl;
    }

    const descriptions = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
    return "GitHub Actions " + (descriptions[run.conclusion] ?? run.conclusion) + "。\n运行记录：" + runUrl;
  }

  async sendNotification(run) {
    // Reserve one send before contacting Telegram. Its sendMessage API has no idempotency key.
    const claimed = this.first(
      "UPDATE runs SET notify_state = 'sending', notify_due_at = NULL, notify_tries = notify_tries + 1 " +
      "WHERE task_id = ? AND attempt = ? AND notify_state = 'queued' RETURNING attempt",
      run.task_id, run.attempt,
    );
    if (!claimed) return;
    await this.schedule();

    let state = "uncertain";
    let retryAt = null;
    try {
      const response = await fetch("https://api.telegram.org/bot" + this.env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: run.chat_id,
          text: this.notification(run),
          link_preview_options: { is_disabled: true },
        }),
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) {
        state = "sent";
      } else if (response.status === 429 && run.notify_tries < 2) {
        const seconds = result?.parameters?.retry_after;
        state = "queued";
        retryAt = Date.now() + 1000 * (Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 10);
      } else if (response.status >= 400 && response.status < 500) {
        state = "failed";
      }
    } catch {
      // Telegram may have accepted the message before the connection failed.
    }

    this.sql.exec(
      "UPDATE runs SET notify_state = ?, notify_due_at = ? WHERE task_id = ? AND attempt = ?",
      state, retryAt, run.task_id, run.attempt,
    );
    if (state === "failed" || state === "uncertain") {
      console.warn("Telegram notification " + state + " for task", run.task_id, run.attempt);
    }
  }

  async alarm() {
    try {
      this.storage.transactionSync(() => this.cleanupTerminalTasks());
      const run = this.first(
        "SELECT runs.*, tasks.chat_id FROM runs JOIN tasks USING(task_id) " +
        "WHERE notify_due_at <= ? ORDER BY notify_due_at LIMIT 1", Date.now(),
      );
      if (run) await this.sendNotification(run);

      const task = this.first(
        "SELECT * FROM tasks WHERE dispatch_due_at <= ? ORDER BY dispatch_due_at LIMIT 1", Date.now(),
      );
      if (task?.dispatch_state === "queued") await this.dispatch(task);
      if (task?.dispatch_state === "checking") await this.reconcile(task);
      if (!run && !task) {
        if ((this.images.nextDue() ?? Infinity) <= Date.now()) await this.images.processProgress();
        else await this.conversation.process();
      }
    } finally {
      await this.schedule();
    }
  }
}
