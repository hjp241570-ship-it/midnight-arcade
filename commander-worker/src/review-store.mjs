import { chatModelLabel, normalizeChatModel } from "./chat-models.mjs";
import { removeTelegramButtons, sendTelegram, sendTelegramReview } from "./telegram.mjs";

export const previewBranchPattern = /^preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reviewLifetimeMs = 12 * 60 * 60 * 1000;
const publishReconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];
const resultGraceMs = 5_000;

function validTaskId(value) {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function isSafeProjectReviewPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 240 || rel.includes("\\") || /[\x00-\x1f\x7f:<>"|?*]/.test(rel)) return false;
  const parts = rel.split("/");
  const forbidden = new Set([".git", ".github", "node_modules", ".wrangler", "dist", "build"]);
  return !parts.some((p) => !p || p === "." || p === ".." || forbidden.has(p.toLowerCase()) ||
    p.toLowerCase() === "agents.md" || /^\.env/i.test(p));
}

export function previewPagesUrl(env, previewBranch) {
  const raw = env?.PAGES_PREVIEW_DOMAIN || env?.SITE_URL;
  if (typeof raw !== "string" || !previewBranchPattern.test(previewBranch ?? "")) return null;
  try {
    const host = new URL(raw.startsWith("http") ? raw : "https://" + raw).hostname.toLowerCase();
    if (!host.endsWith(".pages.dev")) return null;
    const slug = previewBranch.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28).replace(/-+$/g, "");
    return slug ? "https://" + slug + "." + host + "/" : null;
  } catch {
    return null;
  }
}

export class ReviewStore {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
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
    const reviewColumns = this.sql.exec("PRAGMA table_info(site_reviews)").toArray().map(({ name }) => name);
    if (!reviewColumns.includes("scope")) {
      this.sql.exec("ALTER TABLE site_reviews ADD COLUMN scope TEXT NOT NULL DEFAULT 'site_v1'");
    }
    if (!reviewColumns.includes("preview_branch")) {
      this.sql.exec("ALTER TABLE site_reviews ADD COLUMN preview_branch TEXT");
    }
    if (!reviewColumns.includes("preview_commit")) {
      this.sql.exec("ALTER TABLE site_reviews ADD COLUMN preview_commit TEXT");
    }
    if (!reviewColumns.includes("preview_round")) {
      this.sql.exec("ALTER TABLE site_reviews ADD COLUMN preview_round INTEGER NOT NULL DEFAULT 1");
    }
  }

  activeProjectPreview(chatId, now = Date.now()) {
    return this.store.first(
      "SELECT * FROM site_reviews WHERE chat_id=? AND scope='project_add_modify_v1' AND state='pending' " +
      "AND preview_branch IS NOT NULL AND expires_at>? ORDER BY preview_round DESC, created_at DESC, rowid DESC LIMIT 1",
      chatId, now,
    ) ?? null;
  }

  async deleteRemotePreviewBranch(previewBranch) {
    if (!previewBranchPattern.test(previewBranch ?? "") || !this.store.env.GITHUB_DISPATCH_TOKEN) return;
    try {
      await this.store.githubRequest("/git/refs/heads/" + previewBranch, { method: "DELETE" }, "");
    } catch { /* Best-effort remote branch cleanup; never block user interactions. */ }
  }

  recordReviewReady(data) {
    const { task_id: taskId, source_run_id: sourceRunId, source_attempt: attempt,
      artifact_id: artifactId, base_commit: baseCommit, summary, preview, files,
      scope: rawScope, preview_branch: previewBranch, preview_commit: previewCommit } = data;
    const isProjectPreview = rawScope === "project_add_modify_v1" || Boolean(previewBranch);
    const validFiles = Array.isArray(files) && files.length > 0 && files.length <= 100 &&
      files.every((file) => isProjectPreview
        ? isSafeProjectReviewPath(file)
        : (typeof file === "string" && file.length <= 240 && !file.includes("\\") &&
          (file === "index.html" || /^(?:games|css|js)\//.test(file)) &&
          !file.split("/").some((part) => !part || part === "." || part === ".." || part.startsWith("."))));
    if (!validTaskId(taskId) || !Number.isSafeInteger(sourceRunId) || sourceRunId <= 0 ||
        !Number.isSafeInteger(attempt) || attempt <= 0 ||
        !Number.isSafeInteger(artifactId) || (isProjectPreview ? artifactId < 0 : artifactId <= 0) ||
        typeof baseCommit !== "string" || !/^[a-f0-9]{40}$/.test(baseCommit) ||
        typeof summary !== "string" || !summary.trim() || summary.length > 500 ||
        typeof preview !== "string" || !preview.trim() || preview.length > 1200 || !validFiles ||
        (isProjectPreview && (!previewBranchPattern.test(previewBranch ?? "") || !/^[a-f0-9]{40}$/.test(previewCommit ?? "")))) {
      return { status: 400, error: "Invalid review metadata" };
    }
    const task = this.store.first("SELECT * FROM tasks WHERE task_id=?", taskId);
    if (!task || task.run_id !== sourceRunId || task.dispatch_state !== "dispatched" ||
        (isProjectPreview && (task.scope !== "project_add_modify_v1" || (task.preview_branch && task.preview_branch !== previewBranch)))) {
      return { status: 409, error: "Review does not match the active task" };
    }
    const existing = this.store.first("SELECT source_run_id,source_attempt,artifact_id FROM site_reviews WHERE task_id=?", taskId);
    if (existing) {
      return existing.source_run_id === sourceRunId && existing.source_attempt === attempt && existing.artifact_id === artifactId
        ? { existing: true } : { status: 409, error: "Task already has a review" };
    }
    let supersededMessageId = null;
    let previewRound = 1;
    if (isProjectPreview) {
      const priorCount = this.store.first(
        "SELECT COUNT(*) AS n FROM site_reviews WHERE chat_id=? AND preview_branch=?",
        task.chat_id, previewBranch,
      )?.n ?? 0;
      previewRound = priorCount + 1;
      const priorPending = this.store.first(
        "UPDATE site_reviews SET state='superseded',dispatch_due_at=NULL " +
        "WHERE chat_id=? AND preview_branch=? AND state='pending' RETURNING message_id",
        task.chat_id, previewBranch,
      );
      supersededMessageId = priorPending?.message_id ?? null;
    }
    const reviewId = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO site_reviews (task_id,chat_id,review_id,source_run_id,source_attempt,artifact_id,base_commit,summary,preview,files,state,created_at,expires_at,scope,preview_branch,preview_commit,preview_round) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?,?,?)",
      taskId, task.chat_id, reviewId, sourceRunId, attempt, artifactId, baseCommit, summary.trim(),
      preview, JSON.stringify([...new Set(files)]), Date.now(), Date.now() + reviewLifetimeMs,
      isProjectPreview ? "project_add_modify_v1" : "site_v1",
      isProjectPreview ? previewBranch : null,
      isProjectPreview ? previewCommit : null,
      previewRound,
    );
    return { review: this.store.first("SELECT * FROM site_reviews WHERE task_id=?", taskId), supersededMessageId };
  }

  async handleReviewReady(data) {
    const result = this.store.storage.transactionSync(() => this.recordReviewReady(data));
    if (result.error) return Response.json({ ok: false, error: result.error }, { status: result.status });
    if (result.existing) return Response.json({ ok: true, duplicate: true });
    if (result.supersededMessageId) {
      await removeTelegramButtons(this.store.env, result.review.chat_id, result.supersededMessageId);
    }
    const review = result.review;
    const isProjectPreview = review.scope === "project_add_modify_v1" && Boolean(review.preview_branch);
    const taskModelId = this.store.first("SELECT model_id FROM tasks WHERE task_id=?", review.task_id)?.model_id;
    const model = normalizeChatModel(taskModelId) ? chatModelLabel(this.store.env, taskModelId) : "模型未绑定";
    const paths = JSON.parse(review.files);
    const shown = paths.slice(0, 12).map((name) => "• " + name.slice(0, 80));
    if (paths.length > shown.length) shown.push("…以及另外 " + (paths.length - shown.length) + " 个文件");
    const listing = shown.join("\n");
    const pagesPreview = isProjectPreview ? previewPagesUrl(this.store.env, review.preview_branch) : null;
    const cardText = isProjectPreview
      ? "🧪 项目预览分支已就绪（第 " + (review.preview_round ?? 1) + " 轮）\n模型：" + model +
        "\n摘要：" + review.summary +
        "\n预览分支：" + review.preview_branch + "（提交 " + (review.preview_commit ?? "").slice(0, 12) + "）" +
        (pagesPreview ? "\n在线预览：" + pagesPreview : "") +
        "\n分支源码：https://github.com/" + this.store.repo + "/tree/" + review.preview_branch +
        "\n涉及文件：\n" + listing +
        "\n变更预览：\n" + review.preview +
        "\n源运行：https://github.com/" + this.store.repo + "/actions/runs/" + review.source_run_id +
        "\n\n💬 想继续微调？直接发消息描述修改点，我会在同一预览分支上叠加第 " + ((review.preview_round ?? 1) + 1) +
        " 轮修改；满意后点「✅ 合并上线」（或发 /mergepreview），放弃请点「🗑️ 放弃预览」（或发 /discardpreview）。"
      : "网站补丁需要你审核后才会发布。\n模型：" + model + "\n摘要：" + review.summary +
        "\n涉及文件：\n" + listing +
        "\n补丁预览：\n" + review.preview +
        "\n源运行：https://github.com/" + this.store.repo + "/actions/runs/" + review.source_run_id +
        "\n\n确认后会启动独立发布任务；如果 main 已变化，发布会安全停止并要求重新生成。";
    const delivery = await sendTelegramReview(this.store.env, review.chat_id, cardText, review.review_id, { isProjectPreview });
    const messageId = delivery.result?.message_id;
    this.store.storage.transactionSync(() => {
      if (Number.isSafeInteger(messageId) && messageId > 0) {
        this.sql.exec("UPDATE site_reviews SET message_id=? WHERE task_id=? AND state='pending'", messageId, review.task_id);
      } else {
        this.sql.exec("UPDATE site_reviews SET state='failed', notify_state='failed' WHERE task_id=? AND state='pending'", review.task_id);
      }
    });
    if (!Number.isSafeInteger(messageId) || messageId <= 0) {
      await this.store.schedule();
      return Response.json({ ok: false, error: "Could not deliver patch review to Telegram" }, { status: 502 });
    }
    await this.store.schedule();
    return Response.json({ ok: true });
  }

  reviewAction(update) {
    const review = this.store.first("SELECT * FROM site_reviews WHERE review_id=?", update.proposalId);
    const isProjectPreview = review?.scope === "project_add_modify_v1" && Boolean(review?.preview_branch);
    if (!review || review.chat_id !== update.chatId || review.message_id !== update.messageId ||
        review.state !== "pending" || review.expires_at <= Date.now()) {
      return { reply: isProjectPreview ? "这个预览卡片已失效，请以最新一轮预览或 /status 为准。" : "这个补丁审核已失效，请重新提交修改需求。", announce: true };
    }
    if (update.action === "review_cancel") {
      this.sql.exec("UPDATE site_reviews SET state='cancelled',dispatch_due_at=NULL WHERE task_id=? AND state='pending'", review.task_id);
      return {
        reply: isProjectPreview
          ? "已放弃预览分支 " + review.preview_branch + "，线上 main 未做改动。"
          : "已取消这次补丁发布。",
        removeMessageId: review.message_id,
        announce: true,
        ...(isProjectPreview ? { deletePreviewBranch: review.preview_branch } : {}),
      };
    }
    const claimed = this.store.first(
      "UPDATE site_reviews SET state='dispatching',dispatch_due_at=? WHERE task_id=? AND state='pending' AND expires_at>? RETURNING task_id",
      Date.now(), review.task_id, Date.now(),
    );
    if (!claimed) return { reply: "这个补丁审核已失效。", announce: true };
    return {
      reply: isProjectPreview
        ? "已确认合并预览分支 " + review.preview_branch + "，正在做主干校验并发布上线，完成后会发回执。"
        : "已确认补丁，正在启动发布任务。完成后会发回执。",
      removeMessageId: review.message_id,
      announce: true,
    };
  }

  previewCommand(chatId, action) {
    const active = this.activeProjectPreview(chatId);
    if (!active) return { reply: "当前没有待合并的项目预览分支。发送 /status 可查看当前任务状态。" };
    if (action === "discard") {
      this.sql.exec("UPDATE site_reviews SET state='cancelled',dispatch_due_at=NULL WHERE task_id=? AND state='pending'", active.task_id);
      return {
        reply: "已放弃预览分支 " + active.preview_branch + "（共 " + (active.preview_round ?? 1) + " 轮），线上 main 未做改动。",
        ...(active.message_id ? { removeMessageId: active.message_id } : {}),
        deletePreviewBranch: active.preview_branch,
      };
    }
    const claimed = this.store.first(
      "UPDATE site_reviews SET state='dispatching',dispatch_due_at=? WHERE task_id=? AND state='pending' AND expires_at>? RETURNING task_id",
      Date.now(), active.task_id, Date.now(),
    );
    if (!claimed) return { reply: "当前预览已失效或正在合并中。" };
    return {
      reply: "已确认合并预览分支 " + active.preview_branch + "（第 " + (active.preview_round ?? 1) + " 轮），正在做主干校验并发布上线，完成后会发回执。",
      ...(active.message_id ? { removeMessageId: active.message_id } : {}),
    };
  }

  bindPublishRun(taskId, runId) {
    const review = this.store.first("SELECT * FROM site_reviews WHERE task_id=?", taskId);
    if (!review || !["checking", "publishing"].includes(review.state)) return null;
    if (review.publish_run_id) return review.publish_run_id === runId ? review : null;
    this.sql.exec("UPDATE site_reviews SET publish_run_id=?,state='publishing',dispatch_due_at=NULL WHERE task_id=? AND publish_run_id IS NULL", runId, taskId);
    return this.store.first("SELECT * FROM site_reviews WHERE task_id=?", taskId);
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
    await this.store.schedule();
    let response;
    try {
      response = await this.store.githubRequest("/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: {
          task_id: review.task_id,
          source_run_id: String(review.source_run_id),
          artifact_id: String(review.artifact_id),
          base_commit: review.base_commit,
          summary: review.summary,
          ...(review.scope === "project_add_modify_v1" && review.preview_branch ? {
            scope: review.scope,
            preview_branch: review.preview_branch,
            preview_commit: review.preview_commit,
          } : {}),
        } }),
      }, "/actions/workflows/publish-evolve.yml");
    } catch {
      return;
    }
    if (response.ok) {
      const info = await response.json().catch(() => null);
      if (Number.isSafeInteger(info?.workflow_run_id) && info.workflow_run_id > 0) {
        this.store.storage.transactionSync(() => this.bindPublishRun(review.task_id, info.workflow_run_id));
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
    await this.store.schedule();
    const query = new URLSearchParams({
      branch: "main", event: "workflow_dispatch",
      created: ">=" + new Date(review.created_at - 60_000).toISOString().slice(0, 19) + "Z", per_page: "100",
    });
    try {
      const response = await this.store.githubRequest("/runs?" + query, {}, "/actions/workflows/publish-evolve.yml");
      if (response.ok) {
        const { workflow_runs: runs } = await response.json();
        const matches = (Array.isArray(runs) ? runs : []).filter((run) =>
          run.display_title === "Publish Telegram " + review.task_id && Number.isSafeInteger(run.id) && run.id > 0);
        if (matches.length === 1) {
          this.store.storage.transactionSync(() => this.bindPublishRun(review.task_id, matches[0].id));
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
    const claimed = this.store.first("UPDATE site_reviews SET notify_state='sending',notify_due_at=NULL,notify_tries=notify_tries+1 " +
      "WHERE task_id=? AND notify_state='queued' RETURNING task_id", review.task_id);
    if (!claimed) return;
    const runUrl = review.publish_run_id ? "https://github.com/" + this.store.repo + "/actions/runs/" + review.publish_run_id : null;
    const model = normalizeChatModel(review.model_id)
      ? chatModelLabel(this.store.env, review.model_id) : "模型未绑定";
    const modelLine = "模型：" + model + "\n";
    const isProjectPreview = review.scope === "project_add_modify_v1" && Boolean(review.preview_branch);
    let text;
    if (review.publish_conclusion === "success") {
      if (isProjectPreview) {
        text = modelLine + "项目预览分支 " + review.preview_branch + "（共 " + (review.preview_round ?? 1) +
          " 轮迭代）已通过主干校验并合并上线，预览分支已自动清理。若本次修改了 Worker，其部署也已通过；静态站点部署可能仍在 Cloudflare Pages 构建中。\n" +
          (review.publish_summary || review.summary) +
          (review.commit_sha ? "\n提交：" + review.commit_sha.slice(0, 12) : "") +
          "\n运行记录：" + runUrl;
      } else {
        text = review.changed === 1
          ? modelLine + "补丁已审核并推送，通常约 20–30 秒生效。\n" + (review.publish_summary || review.summary) +
            "\n站点：" + this.store.env.SITE_URL + "\n提交：" + (review.commit_sha ?? "").slice(0, 12) + "\n运行记录：" + runUrl
          : modelLine + "补丁发布工作流成功，提交摘要暂不可用，站点通常约 20–30 秒生效。\n站点：" +
            this.store.env.SITE_URL + "\n运行记录：" + runUrl;
      }
    } else {
      const labels = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
      text = modelLine + (isProjectPreview ? "项目预览合并任务" : "已审核补丁的发布任务") + (labels[review.publish_conclusion] ?? "未完成") +
        "。\n运行记录：" + (runUrl ?? "请查看 GitHub Actions");
    }
    const delivery = await sendTelegram(this.store.env, review.chat_id, text);
    const sent = Number.isSafeInteger(delivery.result?.message_id);
    const state = sent ? "sent" : delivery.status === 429 && review.notify_tries < 1 ? "queued" : "uncertain";
    const retryAt = state === "queued" ? Date.now() + delivery.retryAfterMs : null;
    const reviewState = state === "queued" ? review.state
      : state === "sent" && review.publish_conclusion === "success" ? "published" : "failed";
    this.sql.exec("UPDATE site_reviews SET notify_state=?,notify_due_at=?,state=? WHERE task_id=?",
      state, retryAt, reviewState, review.task_id);
  }

  async expireOne(now = Date.now()) {
    const expired = this.store.first(
      "UPDATE site_reviews SET state='expired',dispatch_due_at=NULL WHERE task_id=(" +
      "SELECT task_id FROM site_reviews WHERE state='pending' AND expires_at <= ? ORDER BY expires_at LIMIT 1) " +
      "AND state='pending' RETURNING chat_id,message_id", now,
    );
    if (expired?.message_id) await removeTelegramButtons(this.store.env, expired.chat_id, expired.message_id);
    return expired ?? null;
  }
}
