import { Conversation } from "./conversation.mjs";
import { ImageTasks } from "./image-tasks.mjs";
import { chatModelLabel, normalizeChatModel } from "./chat-models.mjs";
import { removeTelegramButtons, sendTelegram, sendTelegramReview } from "./telegram.mjs";

const workflowPath = "/actions/workflows/evolve.yml";
const dispatchTimeoutMs = 8_000;
const reconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];
const resultGraceMs = 5_000;
const terminalTaskRetentionMs = 90 * 24 * 60 * 60 * 1000;
const terminalCleanupBatchSize = 100;
const reviewLifetimeMs = 12 * 60 * 60 * 1000;
const publishReconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];

export function validTaskId(value) {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

export function taskIdFromRunName(name) {
  const taskId = typeof name === "string" && name.startsWith("Telegram ") ? name.slice(9) : null;
  return validTaskId(taskId) ? taskId : null;
}

export function taskIdFromPublishRunName(name) {
  const taskId = typeof name === "string" && name.startsWith("Publish Telegram ") ? name.slice(17) : null;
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
      "created_at INTEGER NOT NULL, prompt TEXT, model_id TEXT, run_id INTEGER UNIQUE, " +
      "dispatch_state TEXT NOT NULL, dispatch_due_at INTEGER, checks INTEGER NOT NULL DEFAULT 0)",
    );
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "model_id")) {
      // Existing queued tasks have no reliable model snapshot. Leave them NULL
      // so dispatch can fail closed instead of silently charging another provider.
      this.sql.exec("ALTER TABLE tasks ADD COLUMN model_id TEXT");
    }
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS runs (" +
      "task_id TEXT NOT NULL REFERENCES tasks(task_id), run_id INTEGER, attempt INTEGER NOT NULL, " +
      "conclusion TEXT, changed INTEGER, commit_sha TEXT, summary TEXT, " +
      "notify_state TEXT, notify_due_at INTEGER, notify_tries INTEGER NOT NULL DEFAULT 0, " +
      "PRIMARY KEY (task_id, attempt), UNIQUE (run_id, attempt))",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS site_reviews (" +
      "task_id TEXT PRIMARY KEY REFERENCES tasks(task_id), chat_id INTEGER NOT NULL, " +
      "review_id TEXT NOT NULL UNIQUE, source_run_id INTEGER NOT NULL UNIQUE, source_attempt INTEGER NOT NULL, " +
      "artifact_id INTEGER NOT NULL, base_commit TEXT NOT NULL, summary TEXT NOT NULL, preview TEXT NOT NULL, files TEXT NOT NULL, " +
      "state TEXT NOT NULL, message_id INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, " +
      "dispatch_due_at INTEGER, checks INTEGER NOT NULL DEFAULT 0, publish_run_id INTEGER UNIQUE, " +
      "publish_attempt INTEGER, publish_conclusion TEXT, changed INTEGER, commit_sha TEXT, publish_summary TEXT, " +
      "notify_state TEXT, notify_due_at INTEGER, notify_tries INTEGER NOT NULL DEFAULT 0)",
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
      case "/review-ready": {
        const result = this.storage.transactionSync(() => this.recordReviewReady(data));
        if (result.error) return Response.json({ ok: false, error: result.error }, { status: result.status });
        if (result.existing) return Response.json({ ok: true, duplicate: true });
        const review = result.review;
        const taskModelId = this.first("SELECT model_id FROM tasks WHERE task_id=?", review.task_id)?.model_id;
        const model = normalizeChatModel(taskModelId) ? chatModelLabel(this.env, taskModelId) : "模型未绑定";
        const paths = JSON.parse(review.files);
        const shown = paths.slice(0, 12).map((name) => "• " + name.slice(0, 80));
        if (paths.length > shown.length) shown.push("…以及另外 " + (paths.length - shown.length) + " 个文件");
        const listing = shown.join("\n");
        const delivery = await sendTelegramReview(this.env, review.chat_id,
          "网站补丁需要你审核后才会发布。\n模型：" + model + "\n摘要：" + review.summary +
          "\n涉及文件：\n" + listing +
          "\n补丁预览：\n" + review.preview +
          "\n源运行：https://github.com/" + this.repo + "/actions/runs/" + review.source_run_id +
          "\n\n确认后会启动独立发布任务；如果 main 已变化，发布会安全停止并要求重新生成。", review.review_id);
        const messageId = delivery.result?.message_id;
        this.storage.transactionSync(() => {
          if (Number.isSafeInteger(messageId) && messageId > 0) {
            this.sql.exec("UPDATE site_reviews SET message_id=? WHERE task_id=? AND state='pending'", messageId, review.task_id);
          } else {
            this.sql.exec("UPDATE site_reviews SET state='failed', notify_state='failed' WHERE task_id=? AND state='pending'", review.task_id);
          }
        });
        if (!Number.isSafeInteger(messageId) || messageId <= 0) {
          await this.schedule();
          return Response.json({ ok: false, error: "Could not deliver patch review to Telegram" }, { status: 502 });
        }
        await this.schedule();
        return Response.json({ ok: true });
      }
      case "/publish-completed":
        this.storage.transactionSync(() => this.recordPublishCompletion(data));
        await this.schedule();
        return Response.json({ ok: true });
      default:
        return new Response(null, { status: 404 });
    }
  }

  enqueueTask(updateId, chatId, prompt, modelId) {
    const selectedModel = normalizeChatModel(modelId);
    if (!selectedModel) throw new TypeError("A supported model must be selected for every site task");
    return this.first(
      "INSERT INTO tasks (task_id, chat_id, update_id, created_at, prompt, model_id, dispatch_state, dispatch_due_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'queued', ?) ON CONFLICT(update_id) DO NOTHING RETURNING task_id",
      crypto.randomUUID(), chatId, updateId, Date.now(), prompt, selectedModel, Date.now(),
    );
  }

  cleanupTerminalTasks(now = Date.now()) {
    const cutoff = now - terminalTaskRetentionMs;
    const oldReviews = this.sql.exec(
      "SELECT task_id FROM site_reviews WHERE created_at < ? AND state IN ('published','cancelled','expired','failed') " +
      "AND (notify_state IS NULL OR notify_state IN ('sent','failed','uncertain')) " +
      "ORDER BY created_at LIMIT ?", cutoff, terminalCleanupBatchSize,
    ).toArray();
    for (const { task_id: taskId } of oldReviews) {
      this.sql.exec("DELETE FROM site_reviews WHERE task_id=?", taskId);
    }
    const candidates = this.sql.exec(
      "SELECT t.task_id FROM tasks t WHERE t.created_at < ? " +
      "AND t.dispatch_state IN ('dispatched', 'failed') " +
      "AND NOT EXISTS (SELECT 1 FROM site_reviews sr WHERE sr.task_id=t.task_id) " +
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

  recordReviewReady(data) {
    const { task_id: taskId, source_run_id: sourceRunId, source_attempt: attempt,
      artifact_id: artifactId, base_commit: baseCommit, summary, preview, files } = data;
    if (!validTaskId(taskId) || !Number.isSafeInteger(sourceRunId) || sourceRunId <= 0 ||
        !Number.isSafeInteger(attempt) || attempt <= 0 || !Number.isSafeInteger(artifactId) || artifactId <= 0 ||
        typeof baseCommit !== "string" || !/^[a-f0-9]{40}$/.test(baseCommit) ||
        typeof summary !== "string" || !summary.trim() || summary.length > 500 ||
        typeof preview !== "string" || !preview.trim() || preview.length > 1200 ||
        !Array.isArray(files) || !files.length || files.length > 100 ||
        files.some((file) => typeof file !== "string" || file.length > 240 || file.includes("\\") ||
          !(file === "index.html" || /^(?:games|css|js)\//.test(file)) ||
          file.split("/").some((part) => !part || part === "." || part === ".." || part.startsWith(".")))) {
      return { status: 400, error: "Invalid review metadata" };
    }
    const task = this.first("SELECT * FROM tasks WHERE task_id=?", taskId);
    if (!task || task.run_id !== sourceRunId || task.dispatch_state !== "dispatched") {
      return { status: 409, error: "Review does not match the active task" };
    }
    const existing = this.first("SELECT source_run_id,source_attempt,artifact_id FROM site_reviews WHERE task_id=?", taskId);
    if (existing) {
      return existing.source_run_id === sourceRunId && existing.source_attempt === attempt && existing.artifact_id === artifactId
        ? { existing: true } : { status: 409, error: "Task already has a review" };
    }
    const reviewId = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO site_reviews (task_id,chat_id,review_id,source_run_id,source_attempt,artifact_id,base_commit,summary,preview,files,state,created_at,expires_at) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)",
      taskId, task.chat_id, reviewId, sourceRunId, attempt, artifactId, baseCommit, summary.trim(),
      preview, JSON.stringify([...new Set(files)]), Date.now(), Date.now() + reviewLifetimeMs,
    );
    return { review: this.first("SELECT * FROM site_reviews WHERE task_id=?", taskId) };
  }

  reviewAction(update) {
    const review = this.first("SELECT * FROM site_reviews WHERE review_id=?", update.proposalId);
    if (!review || review.chat_id !== update.chatId || review.message_id !== update.messageId ||
        review.state !== "pending" || review.expires_at <= Date.now()) {
      return { reply: "这个补丁审核已失效，请重新提交修改需求。", announce: true };
    }
    if (update.action === "review_cancel") {
      this.sql.exec("UPDATE site_reviews SET state='cancelled',dispatch_due_at=NULL WHERE task_id=? AND state='pending'", review.task_id);
      return { reply: "已取消这次补丁发布。", removeMessageId: review.message_id, announce: true };
    }
    const claimed = this.first(
      "UPDATE site_reviews SET state='dispatching',dispatch_due_at=? WHERE task_id=? AND state='pending' AND expires_at>? RETURNING task_id",
      Date.now(), review.task_id, Date.now(),
    );
    if (!claimed) return { reply: "这个补丁审核已失效。", announce: true };
    return { reply: "已确认补丁，正在启动发布任务。完成后会发回执。", removeMessageId: review.message_id, announce: true };
  }

  async schedule() {
    const { next: taskDue } = this.first(
      "SELECT MIN(due_at) AS next FROM (" +
      "SELECT MIN(dispatch_due_at) AS due_at FROM tasks " +
      "UNION ALL SELECT MIN(notify_due_at) FROM runs " +
      "UNION ALL SELECT MIN(dispatch_due_at) FROM site_reviews " +
      "UNION ALL SELECT MIN(notify_due_at) FROM site_reviews " +
      "UNION ALL SELECT MIN(expires_at) FROM site_reviews WHERE state='pending')",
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
    const review = this.first("SELECT * FROM site_reviews WHERE task_id=?", taskId);
    if (review && review.source_run_id === runId) return;
    if (review && review.state !== "failed" && review.state !== "pending" && review.state !== "cancelled" && review.state !== "expired") {
      if (review.publish_run_id && review.publish_run_id !== runId) return;
      if (!review.publish_run_id) {
        this.sql.exec("UPDATE site_reviews SET publish_run_id=?,state='publishing',dispatch_due_at=NULL " +
          "WHERE task_id=? AND publish_run_id IS NULL", runId, taskId);
      }
      this.sql.exec(
        "UPDATE site_reviews SET changed=?,commit_sha=?,publish_summary=? " +
        "WHERE task_id=? AND publish_run_id=? AND commit_sha IS NULL",
        Number(changed), sha, summary, taskId, runId,
      );
      return;
    }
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
    const review = this.first("SELECT state,source_run_id FROM site_reviews WHERE task_id=?", taskId);
    if (review && review.source_run_id === runId && review.state !== "failed") {
      this.sql.exec(
        "INSERT INTO runs (task_id,run_id,attempt,conclusion,notify_state) VALUES (?,?,?,?, 'sent') " +
        "ON CONFLICT(task_id,attempt) DO NOTHING",
        taskId, runId, attempt, conclusion,
      );
      return;
    }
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

  bindPublishRun(taskId, runId) {
    const review = this.first("SELECT * FROM site_reviews WHERE task_id=?", taskId);
    if (!review || !["checking", "publishing"].includes(review.state)) return null;
    if (review.publish_run_id) return review.publish_run_id === runId ? review : null;
    this.sql.exec("UPDATE site_reviews SET publish_run_id=?,state='publishing',dispatch_due_at=NULL WHERE task_id=? AND publish_run_id IS NULL", runId, taskId);
    return this.first("SELECT * FROM site_reviews WHERE task_id=?", taskId);
  }

  recordPublishCompletion({ taskId, runId, attempt, conclusion }) {
    const review = this.bindPublishRun(taskId, runId);
    if (!review) return;
    const due = Date.now() + (conclusion === "success" ? (review.commit_sha ? resultGraceMs : 15_000) : 0);
    this.sql.exec(
      "UPDATE site_reviews SET publish_conclusion=?,publish_attempt=?,notify_state='queued',notify_due_at=? " +
      "WHERE task_id=? AND publish_run_id=? AND publish_conclusion IS NULL",
      conclusion, attempt, due, taskId, runId,
    );
  }

  async dispatchReviewedPatch(review) {
    this.sql.exec(
      "UPDATE site_reviews SET state='checking',checks=checks+1,dispatch_due_at=? WHERE task_id=? AND state IN ('dispatching','checking')",
      Date.now() + 13_000, review.task_id,
    );
    await this.schedule();
    let response;
    try {
      response = await this.githubRequest("/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: {
          task_id: review.task_id,
          source_run_id: String(review.source_run_id),
          artifact_id: String(review.artifact_id),
          base_commit: review.base_commit,
          summary: review.summary,
        } }),
      }, "/actions/workflows/publish-evolve.yml");
    } catch {
      return;
    }
    if (response.ok) {
      const info = await response.json().catch(() => null);
      if (Number.isSafeInteger(info?.workflow_run_id) && info.workflow_run_id > 0) {
        this.storage.transactionSync(() => this.bindPublishRun(review.task_id, info.workflow_run_id));
      }
    } else if (response.status >= 400 && response.status < 500 && response.status !== 408) {
      this.sql.exec("UPDATE site_reviews SET state='failed',publish_conclusion='failure',notify_state='queued',notify_due_at=? WHERE task_id=?",
        Date.now(), review.task_id);
    }
  }

  async reconcileReviewedPatch(review) {
    const delay = publishReconcileDelaysMs[Math.min(review.checks, publishReconcileDelaysMs.length - 1)];
    this.sql.exec("UPDATE site_reviews SET checks=checks+1,dispatch_due_at=? WHERE task_id=? AND state='checking'",
      Date.now() + delay + 8_000, review.task_id);
    await this.schedule();
    const query = new URLSearchParams({
      branch: "main", event: "workflow_dispatch",
      created: ">=" + new Date(review.created_at - 60_000).toISOString().slice(0, 19) + "Z", per_page: "100",
    });
    try {
      const response = await this.githubRequest("/runs?" + query, {}, "/actions/workflows/publish-evolve.yml");
      if (response.ok) {
        const { workflow_runs: runs } = await response.json();
        const matches = (Array.isArray(runs) ? runs : []).filter((run) =>
          run.display_title === "Publish Telegram " + review.task_id && Number.isSafeInteger(run.id) && run.id > 0);
        if (matches.length === 1) {
          this.storage.transactionSync(() => this.bindPublishRun(review.task_id, matches[0].id));
          return;
        }
      }
    } catch { /* The next alarm checks again without dispatching a duplicate. */ }
    if (review.checks + 1 >= publishReconcileDelaysMs.length) {
      this.sql.exec("UPDATE site_reviews SET state='failed',publish_conclusion='failure',notify_state='queued',notify_due_at=? " +
        "WHERE task_id=? AND state='checking'", Date.now(), review.task_id);
    }
  }

  async sendReviewNotification(review) {
    const claimed = this.first("UPDATE site_reviews SET notify_state='sending',notify_due_at=NULL,notify_tries=notify_tries+1 " +
      "WHERE task_id=? AND notify_state='queued' RETURNING task_id", review.task_id);
    if (!claimed) return;
    const runUrl = review.publish_run_id ? "https://github.com/" + this.repo + "/actions/runs/" + review.publish_run_id : null;
    const model = normalizeChatModel(review.model_id)
      ? chatModelLabel(this.env, review.model_id) : "模型未绑定";
    const modelLine = "模型：" + model + "\n";
    let text;
    if (review.publish_conclusion === "success") {
      text = review.changed === 1
        ? modelLine + "补丁已审核并推送，通常约 20–30 秒生效。\n" + (review.publish_summary || review.summary) +
          "\n站点：" + this.env.SITE_URL + "\n提交：" + (review.commit_sha ?? "").slice(0, 12) + "\n运行记录：" + runUrl
        : modelLine + "补丁发布工作流成功，提交摘要暂不可用，站点通常约 20–30 秒生效。\n站点：" +
          this.env.SITE_URL + "\n运行记录：" + runUrl;
    } else {
      const labels = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
      text = modelLine + "已审核补丁的发布任务" + (labels[review.publish_conclusion] ?? "未完成") +
        "。\n运行记录：" + (runUrl ?? "请查看 GitHub Actions");
    }
    const delivery = await sendTelegram(this.env, review.chat_id, text);
    const sent = Number.isSafeInteger(delivery.result?.message_id);
    const state = sent ? "sent" : delivery.status === 429 && review.notify_tries < 1 ? "queued" : "uncertain";
    const retryAt = state === "queued" ? Date.now() + delivery.retryAfterMs : null;
    const reviewState = state === "queued" ? review.state
      : state === "sent" && review.publish_conclusion === "success" ? "published" : "failed";
    this.sql.exec("UPDATE site_reviews SET notify_state=?,notify_due_at=?,state=? WHERE task_id=?",
      state, retryAt, reviewState, review.task_id);
  }

  githubRequest(path, init = {}, workflow = workflowPath) {
    return fetch("https://api.github.com/repos/" + this.repo + workflow + path, {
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
    const modelId = normalizeChatModel(task.model_id);
    if (!modelId) {
      this.sql.exec(
        "UPDATE tasks SET dispatch_state = 'failed', prompt = NULL, dispatch_due_at = NULL WHERE task_id = ?",
        task.task_id,
      );
      this.sql.exec(
        "INSERT INTO runs (task_id, attempt, conclusion, summary, notify_state, notify_due_at) " +
        "VALUES (?, 0, 'dispatch_failed', ?, 'queued', ?) ON CONFLICT(task_id, attempt) DO NOTHING",
        task.task_id, "模型选择缺失，请重新确认任务。", Date.now(),
      );
      await this.schedule();
      return;
    }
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
        body: JSON.stringify({ ref: "main", inputs: { prompt: task.prompt, task_id: task.task_id, model_id: modelId } }),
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
    const model = normalizeChatModel(run.task_model_id)
      ? chatModelLabel(this.env, run.task_model_id) : "模型未绑定";
    const modelLine = "模型：" + model + "\n";
    if (run.conclusion === "dispatch_failed") return modelLine + "GitHub 派发失败（" + run.summary + "）。";
    if (run.conclusion === "success") {
      if (run.changed === 0) return modelLine + "本次无改动。\n运行记录：" + runUrl;
      if (run.changed === 1) {
        return modelLine + "代码已推送，通常约 20–30 秒生效。\n" +
          (run.summary || "摘要暂不可用") + "\n站点：" + this.env.SITE_URL +
          "\n提交：" + run.commit_sha.slice(0, 12) + "\n运行记录：" + runUrl;
      }
      return modelLine + "GitHub Actions 已成功，改动摘要暂不可用。\n运行记录：" + runUrl;
    }

    const descriptions = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
    return modelLine + "GitHub Actions " + (descriptions[run.conclusion] ?? run.conclusion) + "。\n运行记录：" + runUrl;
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
        "SELECT runs.*, tasks.chat_id, tasks.model_id AS task_model_id FROM runs JOIN tasks USING(task_id) " +
        "WHERE notify_due_at <= ? ORDER BY notify_due_at LIMIT 1", Date.now(),
      );
      if (run) await this.sendNotification(run);

      const reviewNotice = this.first(
        "SELECT site_reviews.*, tasks.chat_id, tasks.model_id FROM site_reviews JOIN tasks USING(task_id) " +
        "WHERE site_reviews.notify_due_at <= ? AND site_reviews.notify_state='queued' " +
        "ORDER BY site_reviews.notify_due_at LIMIT 1", Date.now(),
      );
      if (reviewNotice) await this.sendReviewNotification(reviewNotice);

      const task = this.first(
        "SELECT * FROM tasks WHERE dispatch_due_at <= ? ORDER BY dispatch_due_at LIMIT 1", Date.now(),
      );
      if (task?.dispatch_state === "queued") await this.dispatch(task);
      if (task?.dispatch_state === "checking") await this.reconcile(task);

      const reviewDispatch = this.first(
        "SELECT * FROM site_reviews WHERE dispatch_due_at <= ? AND state IN ('dispatching','checking') " +
        "ORDER BY dispatch_due_at LIMIT 1", Date.now(),
      );
      if (reviewDispatch?.state === "dispatching") await this.dispatchReviewedPatch(reviewDispatch);
      if (reviewDispatch?.state === "checking") await this.reconcileReviewedPatch(reviewDispatch);

      const expired = this.first(
        "UPDATE site_reviews SET state='expired',dispatch_due_at=NULL WHERE task_id=(" +
        "SELECT task_id FROM site_reviews WHERE state='pending' AND expires_at <= ? ORDER BY expires_at LIMIT 1) " +
        "AND state='pending' RETURNING chat_id,message_id", Date.now(),
      );
      if (expired?.message_id) await removeTelegramButtons(this.env, expired.chat_id, expired.message_id);

      if (!run && !reviewNotice && !task && !reviewDispatch && !expired) {
        if ((this.images.nextDue() ?? Infinity) <= Date.now()) await this.images.processProgress();
        else await this.conversation.process();
      }
    } finally {
      await this.schedule();
    }
  }
}
