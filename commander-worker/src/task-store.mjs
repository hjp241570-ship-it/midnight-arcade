import { Conversation } from "./conversation.mjs";
import { ImageTasks } from "./image-tasks.mjs";
import { LocalChat } from "./local-chat.mjs";
import { chatModelLabel, normalizeChatModel } from "./chat-models.mjs";
import { removeTelegramButtons, sendTelegram, sendTelegramReview } from "./telegram.mjs";
import { getAutomationTool, normalizeAutomationConfig } from "./automation-registry.mjs";
import { checkHealthUrls, formatHealthReport } from "./url-health.mjs";
import { toolLimits } from "./tool-registry.mjs";

const workflowPath = "/actions/workflows/evolve.yml";
const dispatchTimeoutMs = 8_000;
const reconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];
const resultGraceMs = 5_000;
const terminalTaskRetentionMs = 90 * 24 * 60 * 60 * 1000;
const terminalCleanupBatchSize = 100;
const reviewLifetimeMs = 12 * 60 * 60 * 1000;
const publishReconcileDelaysMs = [5_000, 10_000, 20_000, 30_000, 60_000];
const automationLimitPerChat = toolLimits.automationActivePerChat;
const automationRetentionMs = 90 * 24 * 60 * 60 * 1000;

function nextAutomationTime(currentAt, frequency, weekdays) {
  if (frequency === "once") return null;
  if (frequency === "daily") return currentAt + 24 * 60 * 60 * 1000;
  for (let day = 1; day <= 7; day++) {
    const candidate = currentAt + day * 24 * 60 * 60 * 1000;
    const weekday = new Date(candidate + 8 * 60 * 60 * 1000).getUTCDay() || 7;
    if (weekdays.includes(weekday)) return candidate;
  }
  return null;
}

async function signAutomationGrant(secret, taskId, automationId, modelId, prompt, scope = "site_v1") {
  if (typeof secret !== "string" || !secret || typeof prompt !== "string") return null;
  try {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    if (!["site_v1", "project_add_modify_v1"].includes(scope)) return null;
    const payload = scope === "project_add_modify_v1"
      ? "project-automation-v1\n" + JSON.stringify([taskId, automationId, modelId, prompt, scope])
      : "site-automation-v1\n" + JSON.stringify([taskId, automationId, modelId, prompt]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
    return [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

async function signProjectConfirmation(secret, taskId, modelId, prompt, previewBranch = null) {
  if (typeof secret !== "string" || !secret || typeof prompt !== "string") return null;
  try {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const payload = previewBranch
      ? "project-confirmation-v2\n" + JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1", previewBranch])
      : "project-confirmation-v1\n" + JSON.stringify([taskId, modelId, prompt, "project_add_modify_v1"]);
    const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload)));
    return [...signature].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

const previewBranchPattern = /^preview\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function isSafeProjectReviewPath(rel) {
  if (typeof rel !== "string" || !rel || rel.length > 240 || rel.includes("\\") || /[\x00-\x1f\x7f:<>"|?*]/.test(rel)) return false;
  const parts = rel.split("/");
  const forbidden = new Set([".git", ".github", "node_modules", ".wrangler", "dist", "build"]);
  return !parts.some((p) => !p || p === "." || p === ".." || forbidden.has(p.toLowerCase()) ||
    p.toLowerCase() === "agents.md" || /^\.env/i.test(p));
}

function previewPagesUrl(env, previewBranch) {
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
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "automation_id")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN automation_id TEXT");
    }
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "scope")) {
      // Existing confirmations never gain new permissions during a rollout.
      this.sql.exec("ALTER TABLE tasks ADD COLUMN scope TEXT NOT NULL DEFAULT 'site_v1'");
    }
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "project_authorization_claimed")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN project_authorization_claimed INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "dispatch_retries")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN dispatch_retries INTEGER NOT NULL DEFAULT 0");
    }
    if (!this.sql.exec("PRAGMA table_info(tasks)").toArray().some(({ name }) => name === "preview_branch")) {
      this.sql.exec("ALTER TABLE tasks ADD COLUMN preview_branch TEXT");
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
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS reminders (" +
      "reminder_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, proposal_id TEXT NOT NULL UNIQUE, " +
      "confirmation_update_id INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL, remind_at INTEGER NOT NULL, " +
      "next_at INTEGER, message TEXT NOT NULL, state TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS reminders_due ON reminders(state, next_at)");
    this.sql.exec("UPDATE reminders SET state='unknown',next_at=NULL WHERE state='sending'");
    const tableNames = new Set(this.sql.exec(
      "SELECT name FROM sqlite_master WHERE type='table'",
    ).toArray().map(({ name }) => name));
    if (tableNames.has("site_automations") && !tableNames.has("automations")) {
      // Preserve all schedules and let SQLite update automation_runs' foreign key.
      this.sql.exec("ALTER TABLE site_automations RENAME TO automations");
    }
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS automations (" +
      "automation_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, proposal_id TEXT NOT NULL UNIQUE, " +
      "confirmation_update_id INTEGER NOT NULL UNIQUE, created_at INTEGER NOT NULL, summary TEXT NOT NULL, " +
      "tool_id TEXT NOT NULL DEFAULT 'site_edit', tool_version INTEGER NOT NULL DEFAULT 1, " +
      "tool_config TEXT NOT NULL DEFAULT '{}', prompt TEXT NOT NULL, model_id TEXT NOT NULL, " +
      "first_at INTEGER NOT NULL, frequency TEXT NOT NULL, " +
      "weekdays TEXT NOT NULL, max_runs INTEGER NOT NULL, run_count INTEGER NOT NULL DEFAULT 0, " +
      "next_at INTEGER, state TEXT NOT NULL, last_error TEXT, last_result TEXT)"
    );
    const automationColumns = this.sql.exec("PRAGMA table_info(automations)").toArray().map(({ name }) => name);
    if (!automationColumns.includes("tool_id")) {
      this.sql.exec("ALTER TABLE automations ADD COLUMN tool_id TEXT NOT NULL DEFAULT 'site_edit'");
    }
    if (!automationColumns.includes("tool_version")) {
      this.sql.exec("ALTER TABLE automations ADD COLUMN tool_version INTEGER NOT NULL DEFAULT 1");
    }
    if (!automationColumns.includes("tool_config")) {
      this.sql.exec("ALTER TABLE automations ADD COLUMN tool_config TEXT NOT NULL DEFAULT '{}'");
    }
    if (!automationColumns.includes("last_result")) {
      this.sql.exec("ALTER TABLE automations ADD COLUMN last_result TEXT");
    }
    this.sql.exec("UPDATE automations SET tool_config=json_object('prompt',prompt) WHERE tool_id='site_edit' AND tool_config='{}'");
    this.sql.exec("CREATE INDEX IF NOT EXISTS automations_due ON automations(state, next_at)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS automation_runs (" +
      "automation_id TEXT NOT NULL REFERENCES automations(automation_id), scheduled_for INTEGER NOT NULL, " +
      "run_number INTEGER NOT NULL, task_id TEXT NOT NULL UNIQUE REFERENCES tasks(task_id), state TEXT NOT NULL, " +
      "conclusion TEXT, authorization_claimed INTEGER NOT NULL DEFAULT 0, workflow_run_id INTEGER, " +
      "PRIMARY KEY (automation_id, scheduled_for))"
    );
    const automationRunColumns = this.sql.exec("PRAGMA table_info(automation_runs)").toArray().map(({ name }) => name);
    if (!automationRunColumns.includes("authorization_claimed")) {
      this.sql.exec("ALTER TABLE automation_runs ADD COLUMN authorization_claimed INTEGER NOT NULL DEFAULT 0");
    }
    if (!automationRunColumns.includes("workflow_run_id")) {
      this.sql.exec("ALTER TABLE automation_runs ADD COLUMN workflow_run_id INTEGER");
    }
    this.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS automation_workflow_run ON automation_runs(workflow_run_id) WHERE workflow_run_id IS NOT NULL");
    this.sql.exec("CREATE INDEX IF NOT EXISTS automation_runs_task ON automation_runs(task_id)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS automation_executions (" +
      "execution_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL REFERENCES automations(automation_id), " +
      "scheduled_for INTEGER NOT NULL, run_number INTEGER NOT NULL, state TEXT NOT NULL, " +
      "result TEXT, started_at INTEGER, completed_at INTEGER, UNIQUE (automation_id, scheduled_for))"
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS automation_executions_due ON automation_executions(state, scheduled_for)");
    this.storage.transactionSync(() => {
      // An interrupted external request or report may already have taken effect.
      // Stop its plan without replaying the occurrence or holding an active slot.
      this.sql.exec(
        "UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE state IN ('active','paused') " +
        "AND automation_id IN (SELECT automation_id FROM automation_executions WHERE state='running')",
        "上次巡检执行被中断，结果待核实；未自动重试。",
      );
      this.sql.exec(
        "UPDATE automation_executions SET state='unknown',completed_at=? WHERE state='running'",
        Date.now(),
      );
    });
    this.sql.exec("CREATE TABLE IF NOT EXISTS automation_sequences (sequence_id INTEGER PRIMARY KEY AUTOINCREMENT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_due ON tasks(dispatch_due_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS tasks_retention ON tasks(created_at, dispatch_state)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS runs_due ON runs(notify_due_at)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS model_usage (" +
      "usage_id TEXT PRIMARY KEY, chat_id INTEGER NOT NULL, source TEXT NOT NULL, task_id TEXT, " +
      "update_id INTEGER, call_index INTEGER NOT NULL, recorded_at INTEGER NOT NULL, " +
      "model_id TEXT, response_model TEXT, outcome TEXT NOT NULL, http_status INTEGER, " +
      "prompt_tokens INTEGER, cache_hit_tokens INTEGER, cache_miss_tokens INTEGER, " +
      "completion_tokens INTEGER, reasoning_tokens INTEGER)",
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS model_usage_chat_time ON model_usage(chat_id, recorded_at)");
    this.images = new ImageTasks(this);
    this.conversation = new Conversation(this);
    this.localChat = new LocalChat(this);
  }

  first(query, ...args) {
    return this.sql.exec(query, ...args).toArray()[0];
  }

  insertModelUsage({ usageId, chatId, source, taskId = null, updateId = null, callIndex, event }) {
    if (!Number.isSafeInteger(chatId) || chatId <= 0 || typeof usageId !== "string" ||
        typeof source !== "string" || !Number.isSafeInteger(callIndex) || callIndex <= 0) return;
    const optionalCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
    const safeLabel = (value) => typeof value === "string" && /^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(value)
      ? value : null;
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO model_usage (usage_id, chat_id, source, task_id, update_id, call_index, recorded_at, model_id, response_model, outcome, " +
      "http_status, prompt_tokens, cache_hit_tokens, cache_miss_tokens, completion_tokens, reasoning_tokens) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(usage_id) DO NOTHING",
      usageId, chatId, source, taskId, updateId, callIndex, now, safeLabel(event.requested_model), safeLabel(event.response_model),
      safeLabel(event.outcome) ?? "unknown", optionalCount(event.http_status), optionalCount(event.prompt_tokens),
      optionalCount(event.prompt_cache_hit_tokens), optionalCount(event.prompt_cache_miss_tokens),
      optionalCount(event.completion_tokens), optionalCount(event.reasoning_tokens),
    );
    this.sql.exec("DELETE FROM model_usage WHERE recorded_at < ?", now - 90 * 24 * 60 * 60 * 1000);
  }

  recordModelUsage(chatId, event) {
    if (!Number.isSafeInteger(event?.update_id) || event.update_id <= 0 ||
        !Number.isSafeInteger(event?.call_index) || event.call_index <= 0) return;
    this.insertModelUsage({
      usageId: "telegram:" + event.update_id + ":" + event.call_index,
      chatId, source: "telegram", updateId: event.update_id, callIndex: event.call_index, event,
    });
  }

  recordEvolveUsage(taskId, runId, attempt, calls) {
    if (!validTaskId(taskId) || !Number.isSafeInteger(runId) || runId <= 0 ||
        !Number.isSafeInteger(attempt) || attempt <= 0 || !Array.isArray(calls) || calls.length > 48) return;
    const task = this.first("SELECT chat_id FROM tasks WHERE task_id = ?", taskId);
    if (!task) return;
    for (const event of calls) {
      if (!event || !Number.isSafeInteger(event.call_index) || event.call_index <= 0 ||
          typeof event.requested_model !== "string" || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(event.requested_model) ||
          typeof event.outcome !== "string" || !/^[a-z0-9_]{1,32}$/i.test(event.outcome)) continue;
      this.insertModelUsage({
        usageId: "evolve:" + runId + ":" + attempt + ":" + event.call_index,
        chatId: task.chat_id, source: "evolve", taskId, callIndex: event.call_index, event,
      });
    }
  }

  taskList(chatId) {
    const tasks = this.sql.exec(
      "SELECT task_id, CASE WHEN tasks.scope='project_add_modify_v1' THEN '项目' ELSE '网站' END AS kind, " +
      "CASE WHEN reviews.task_id IS NOT NULL THEN 'review:' || reviews.state " +
      "ELSE tasks.dispatch_state END AS state, tasks.model_id, tasks.created_at " +
      "FROM tasks LEFT JOIN site_reviews AS reviews USING(task_id) WHERE tasks.chat_id = ? " +
      "UNION ALL SELECT task_id, '生图' AS kind, state, NULL AS model_id, created_at " +
      "FROM image_tasks WHERE chat_id = ? " +
      "UNION ALL SELECT reminder_id, '提醒' AS kind, " +
      "CASE WHEN state='unknown' THEN 'reminder_unknown' ELSE state END AS state, NULL AS model_id, created_at " +
      "FROM reminders WHERE chat_id = ? " +
      "UNION ALL SELECT automation_id, '自动化' AS kind, state, model_id, created_at " +
      "FROM automations WHERE chat_id = ? ORDER BY created_at DESC LIMIT 8",
      chatId, chatId, chatId, chatId,
    ).toArray();
    if (!tasks.length) return "当前没有历史任务。";
    const labels = {
      queued: "已入队", checking: "核对中", dispatched: "等待回执", unknown: "待核实", failed: "失败",
      pending: "等待审核/合并", dispatching: "准备发布", publishing: "发布中", published: "已发布",
      superseded: "已被新轮次替代", cancelled: "已取消", expired: "已过期", scheduled: "等待提醒", sending: "正在发送提醒",
      sent: "提醒已发送", reminder_unknown: "提醒发送待核实",
      active: "运行中", paused: "已暂停", completed: "已完成",
    };
    return ["最近任务", ...tasks.map(({ task_id: id, kind, state, model_id: modelId }) => {
      const stateKey = state.startsWith("review:") ? state.slice(7) : state;
      return id + " · " + kind + " · " + (labels[stateKey] ?? stateKey) + (modelId && normalizeChatModel(modelId)
        ? " · " + chatModelLabel(this.env, modelId) : "");
    })].join("\n");
  }

  taskDetails(chatId, taskId) {
    if (!taskId) return "发送 /tasks 查看最近任务，再用 /task <完整任务ID> 查询详情。";
    if (!/^[a-f0-9-]{36}$/i.test(taskId)) return "任务 ID 格式无效，请从 /tasks 复制完整 ID。";
    const task = this.first("SELECT * FROM tasks WHERE task_id = ? AND chat_id = ?", taskId, chatId);
    if (task) {
      const run = this.first("SELECT * FROM runs WHERE task_id = ? ORDER BY attempt DESC LIMIT 1", taskId);
      const review = this.first("SELECT * FROM site_reviews WHERE task_id = ? AND chat_id = ?", taskId, chatId);
      const model = normalizeChatModel(task.model_id) ? chatModelLabel(this.env, task.model_id) : "模型未绑定";
      const reviewStates = {
        pending: review?.scope === "project_add_modify_v1"
          ? "等待预览确认合并（" + review.preview_branch + " · 第 " + (review.preview_round ?? 1) + " 轮）"
          : "等待补丁审核",
        superseded: "已被后续预览轮次接替",
        dispatching: "正在启动发布", checking: "正在核对发布",
        publishing: "发布中", published: "已发布", cancelled: "已取消", expired: "已过期", failed: "失败",
      };
      const runId = review ? (review.publish_run_id ?? review.source_run_id) : run?.run_id;
      const runUrl = runId ? "https://github.com/" + this.repo + "/actions/runs/" + runId : null;
      const reviewResult = review?.publish_conclusion
        ? ({ success: "发布成功", failure: "发布失败", cancelled: "已取消", timed_out: "发布超时" }[review.publish_conclusion]
          ?? "发布结果：" + review.publish_conclusion)
        : null;
      const status = review
        ? (review.publish_conclusion === "success" && review.state === "failed"
          ? "发布成功，回执状态待核实" : reviewStates[review.state] ?? review.state)
        : task.dispatch_state;
      const result = review
        ? (reviewResult ?? (review.state === "failed" ? "发布未成功启动或结果待核实"
          : review.state === "cancelled" ? "审核已取消" : review.state === "expired" ? "审核已过期" : "等待发布回执"))
        : (run?.conclusion ?? "等待回执");
      return [
        (task.scope === "project_add_modify_v1" ? "项目任务 " : "网站任务 ") + task.task_id,
        "权限：" + (task.scope === "project_add_modify_v1" ? "全仓新增/修改，不删除" : "静态站点"),
        "模型：" + model,
        "阶段：" + status,
        "运行结果：" + result,
        review?.publish_summary || review?.summary ? "摘要：" + (review.publish_summary || review.summary) :
          (run?.summary ? "摘要：" + run.summary : null),
        runUrl ? "运行记录：" + runUrl : (review ? "源运行：https://github.com/" + this.repo +
          "/actions/runs/" + review.source_run_id : null),
      ].filter(Boolean).join("\n");
    }
    const image = this.first("SELECT task_id, mode, state, phase, created_at FROM image_tasks WHERE task_id = ? AND chat_id = ?",
      taskId, chatId);
    if (!image) {
      const reminder = this.first(
        "SELECT reminder_id, message, remind_at, state FROM reminders WHERE reminder_id = ? AND chat_id = ?",
        taskId, chatId,
      );
      if (!reminder) {
        const automation = this.first(
          "SELECT automation_id,summary,tool_id,state,run_count,max_runs,next_at,last_error,last_result FROM automations " +
          "WHERE automation_id=? AND chat_id=?", taskId, chatId,
        );
        if (!automation) return "没有找到这个任务，或它不属于当前聊天。";
        return ["定时自动化 " + automation.automation_id + " · " +
            (getAutomationTool(automation.tool_id)?.label ?? automation.tool_id),
          "摘要：" + automation.summary, "状态：" + automation.state,
          "运行次数：" + automation.run_count + "/" + automation.max_runs,
          automation.next_at ? "下次运行（北京时间）：" + new Date(automation.next_at)
            .toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : null,
          automation.last_result ? "最近结果：" + automation.last_result : null,
          automation.last_error ? "最近错误：" + automation.last_error : null].filter(Boolean).join("\n");
      }
      const reminderStates = {
        scheduled: "等待提醒", sending: "正在发送", sent: "已发送", unknown: "发送结果待核实",
        cancelled: "已取消", failed: "发送失败",
      };
      return ["提醒 " + reminder.reminder_id,
        "时间（北京时间）：" + new Date(reminder.remind_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
        "状态：" + (reminderStates[reminder.state] ?? reminder.state), "内容：" + reminder.message].join("\n");
    }
    const phaseLabels = {
      queued: "等待电脑领取", waiting_comfy: "等待本地生成器空闲", loading: "准备模型",
      encoding: "编码提示词", generating: "生成中", sampling: "采样中", decoding: "解码图片",
      saving: "保存图片", uploading: "回传图片", sent: "已完成", failed: "失败",
      delivery_unknown: "发送结果待核实", expired: "排队超时", cancelled: "已取消",
    };
    return ["生图任务 " + image.task_id, "模式：" + (image.mode === "preview" ? "预览" : "标准"),
      "阶段：" + (phaseLabels[image.phase] ?? phaseLabels[image.state] ?? image.state),
      "创建时间：" + new Date(image.created_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })].join("\n");
  }

  createReminder(updateId, chatId, proposal) {
    const now = Date.now();
    const remindAt = proposal?.input?.dueAt;
    if (!Number.isSafeInteger(remindAt) || remindAt < now + toolLimits.reminderMinimumLeadMs ||
        remindAt > now + toolLimits.reminderLimitMs) {
      return null;
    }
    const { count } = this.first(
      "SELECT COUNT(*) AS count FROM reminders WHERE chat_id = ? AND state IN ('scheduled','sending')", chatId,
    );
    if (count >= toolLimits.reminderActivePerChat) return null;
    const id = crypto.randomUUID();
    const inserted = this.first(
      "INSERT INTO reminders (reminder_id, chat_id, proposal_id, confirmation_update_id, created_at, remind_at, " +
      "next_at, message, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'scheduled') " +
      "ON CONFLICT DO NOTHING RETURNING reminder_id",
      id, chatId, proposal.id, updateId, now, remindAt, remindAt, proposal.input.message,
    );
    if (!inserted) return null;
    return {
      reminderId: inserted.reminder_id,
      dueLabel: new Date(remindAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
    };
  }

  reminderList(chatId, requestedPage = "1") {
    if (!/^\d{1,2}$/.test(String(requestedPage))) return "用法：/reminders [页码]。";
    const page = Number(requestedPage);
    if (!Number.isSafeInteger(page) || page < 1 || page > 99) return "提醒页码无效。";
    const { total } = this.first(
      "SELECT COUNT(*) AS total FROM reminders WHERE chat_id = ? " +
      "AND state IN ('scheduled','sending','unknown','failed')", chatId,
    );
    const pageSize = 6;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (page > pages) return "没有这一页提醒。当前共 " + total + " 项，最多 " + pages + " 页。";
    const rows = this.sql.exec(
      "SELECT reminder_id, remind_at, message, state FROM reminders WHERE chat_id = ? " +
      "AND state IN ('scheduled','sending','unknown','failed') ORDER BY remind_at LIMIT ? OFFSET ?",
      chatId, pageSize, (page - 1) * pageSize,
    ).toArray();
    if (!rows.length) return "当前没有待执行或待核实的提醒。";
    const labels = { scheduled: "等待", sending: "正在发送", unknown: "发送结果待核实", failed: "发送失败" };
    return ["提醒列表（第 " + page + " / " + pages + " 页，共 " + total + " 项）",
      ...rows.map((reminder) => reminder.reminder_id + " · " +
      new Date(reminder.remind_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) +
      " · " + (labels[reminder.state] ?? reminder.state) + " · " + reminder.message)].join("\n");
  }

  cancelReminder(chatId, prefix) {
    if (typeof prefix !== "string" || !/^[a-f0-9-]{8,36}$/i.test(prefix)) {
      return "提醒 ID 格式无效，请发送 /reminders 查看 ID。";
    }
    const rows = this.sql.exec(
      "SELECT reminder_id FROM reminders WHERE chat_id = ? AND state = 'scheduled' AND reminder_id LIKE ? LIMIT 2",
      chatId, prefix + "%",
    ).toArray();
    if (!rows.length) return "没有找到可取消的待执行提醒。发送 /reminders 查看提醒状态。";
    if (rows.length > 1) return "提醒 ID 不唯一，请复制更长的 ID。";
    this.sql.exec("UPDATE reminders SET state='cancelled',next_at=NULL WHERE reminder_id=? AND chat_id=? AND state='scheduled'",
      rows[0].reminder_id, chatId);
    return "已取消提醒 " + rows[0].reminder_id.slice(0, 8) + "。";
  }

  createAutomation(updateId, chatId, proposal) {
    const input = proposal?.input;
    const now = Date.now();
    const modelId = normalizeChatModel(proposal?.modelId);
    const record = this.automationRecord(proposal, modelId, now);
    if (!record) return null;
    const { count } = this.first(
      "SELECT COUNT(*) AS count FROM automations WHERE chat_id=? AND state IN ('active','paused')", chatId,
    );
    if (count >= automationLimitPerChat) return null;
    const id = crypto.randomUUID();
    const inserted = this.first(
      "INSERT INTO automations (automation_id,chat_id,proposal_id,confirmation_update_id,created_at,summary," +
      "tool_id,tool_version,tool_config,prompt,model_id,first_at,frequency,weekdays,max_runs,next_at,state) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'active') " +
      "ON CONFLICT DO NOTHING RETURNING automation_id",
      id, chatId, proposal.id, updateId, now, proposal.summary, record.toolId, record.tool.version, JSON.stringify(record.config),
      ["site_edit", "project_edit"].includes(record.toolId) ? record.config.prompt : "", modelId, record.input.firstAt, record.input.frequency,
      JSON.stringify(record.input.weekdays), record.input.maxRuns, record.input.firstAt,
    );
    if (!inserted) return null;
    return {
      automationId: inserted.automation_id, summary: proposal.summary, maxRuns: record.input.maxRuns,
      firstLabel: new Date(record.input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
    };
  }

  automationRecord(proposal, modelId, now) {
    const input = proposal?.input;
    const toolId = proposal?.toolId === "site_automation" ? "site_edit"
      : proposal?.toolId === "project_automation" ? "project_edit"
      : proposal?.toolId === "url_monitor_automation" ? "url_health_check" : null;
    const tool = getAutomationTool(toolId);
    const config = normalizeAutomationConfig(toolId, ["site_edit", "project_edit"].includes(toolId)
      ? { prompt: input?.prompt } : { urls: input?.urls });
    const weekdaysValid = input?.frequency === "weekly"
      ? Array.isArray(input.weekdays) && input.weekdays.length >= 1 && input.weekdays.length <= 7 &&
        input.weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) &&
        input.weekdays.includes(new Date(input.firstAt + 8 * 60 * 60 * 1000).getUTCDay() || 7)
      : Array.isArray(input?.weekdays) && input.weekdays.length === 0;
    if (!input || !modelId || typeof proposal.summary !== "string" || !proposal.summary.trim() ||
        proposal.summary.length > 160 || !Number.isSafeInteger(input.firstAt) ||
        input.firstAt < now + toolLimits.automationMinimumLeadMs ||
        input.firstAt > now + toolLimits.automationFirstRunLimitMs || !Number.isInteger(input.maxRuns) ||
        input.maxRuns < 1 || input.maxRuns > toolLimits.automationMaxRuns || !["once", "daily", "weekly"].includes(input.frequency) ||
        !weekdaysValid || (input.frequency === "once" && input.maxRuns !== 1) ||
        (input.frequency !== "once" && input.maxRuns < 2) || !tool || !config || tool.version !== proposal.toolVersion) return null;
    return { input, toolId, tool, config };
  }

  createAutomationBatch(updateId, chatId, proposal) {
    const now = Date.now();
    const modelId = normalizeChatModel(proposal?.modelId);
    if (!modelId || !Array.isArray(proposal?.items) || proposal.items.length < toolLimits.automationBatchMinItems ||
        proposal.items.length > toolLimits.automationBatchMaxItems) return null;
    const records = proposal.items.map((item) => ({ proposal: item, ...this.automationRecord(item, modelId, now) }));
    if (records.some((record) => !record.tool || !record.config)) return null;
    const { count } = this.first(
      "SELECT COUNT(*) AS count FROM automations WHERE chat_id=? AND state IN ('active','paused')", chatId,
    );
    if (count + records.length > automationLimitPerChat) return null;

    const ids = records.map(() => crypto.randomUUID());
    const params = [];
    for (let index = 0; index < records.length; index++) {
      const { proposal: item, input, toolId, tool, config } = records[index];
      const confirmationUpdateId = index === 0 ? updateId
        : -this.first("INSERT INTO automation_sequences DEFAULT VALUES RETURNING sequence_id").sequence_id;
      params.push(ids[index], chatId, crypto.randomUUID(), confirmationUpdateId, now, item.summary,
        toolId, tool.version, JSON.stringify(config), ["site_edit", "project_edit"].includes(toolId) ? config.prompt : "", modelId,
        input.firstAt, input.frequency, JSON.stringify(input.weekdays), input.maxRuns, input.firstAt);
    }
    const row = "(" + Array.from({ length: 16 }, () => "?").join(",") + ",'active')";
    const inserted = this.sql.exec(
      "INSERT INTO automations (automation_id,chat_id,proposal_id,confirmation_update_id,created_at,summary," +
      "tool_id,tool_version,tool_config,prompt,model_id,first_at,frequency,weekdays,max_runs,next_at,state) VALUES " +
      records.map(() => row).join(",") + " RETURNING automation_id",
      ...params,
    ).toArray();
    if (inserted.length !== records.length) return null;
    return records.map((record, index) => ({
      automationId: ids[index],
      summary: record.proposal.summary,
      maxRuns: record.input.maxRuns,
      firstLabel: new Date(record.input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }),
    }));
  }

  automationList(chatId) {
    const rows = this.sql.exec(
      "SELECT automation_id,summary,tool_id,frequency,weekdays,max_runs,run_count,next_at,state,last_error,last_result " +
      "FROM automations WHERE chat_id=? AND state IN ('active','paused','failed','completed','cancelled') " +
      "ORDER BY created_at DESC LIMIT 8", chatId,
    ).toArray();
    if (!rows.length) return "当前没有定时自动化。";
    const labels = { active: "运行中", paused: "已暂停", failed: "已停止（失败）", completed: "已完成" };
    return ["定时自动化（北京时间）", ...rows.map((row) => {
      const weekdays = JSON.parse(row.weekdays);
      const cadence = row.frequency === "once" ? "单次" : row.frequency === "daily" ? "每日" : "每周 " + weekdays.join("、");
      const due = row.next_at ? new Date(row.next_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "无";
      const tool = getAutomationTool(row.tool_id)?.label ?? row.tool_id;
      return row.automation_id + " · " + tool + " · " + row.summary + " · " + (labels[row.state] ?? row.state) +
        " · " + cadence + " · " + row.run_count + "/" + row.max_runs + " 次 · 下次：" + due +
        (row.last_result ? " · 结果：" + row.last_result.slice(0, 120) : "") +
        (row.last_error ? " · 原因：" + row.last_error : "");
    }), "使用 /pauseautomation ID、/resumeautomation ID 或 /deleteautomation ID 管理。"].join("\n");
  }

  setAutomationState(chatId, prefix, action) {
    if (typeof prefix !== "string" || !/^[a-f0-9-]{8,36}$/i.test(prefix)) return "自动化 ID 格式无效，请发送 /automations 查看 ID。";
    const rows = this.sql.exec(
      "SELECT automation_id,state FROM automations WHERE chat_id=? AND automation_id LIKE ? " +
      "AND state IN ('active','paused') LIMIT 2", chatId, prefix + "%",
    ).toArray();
    if (!rows.length) return "没有找到可管理的自动化，或它已结束。";
    if (rows.length > 1) return "自动化 ID 不唯一，请复制更长的 ID。";
    const row = rows[0];
    if (action === "pause") {
      const queued = this.first("SELECT COUNT(*) AS count FROM automation_executions WHERE automation_id=? AND state='queued'",
        row.automation_id).count;
      this.sql.exec("UPDATE automations SET state='paused',next_at=NULL,run_count=MAX(0,run_count-?) " +
        "WHERE automation_id=? AND state='active'", queued, row.automation_id);
      this.sql.exec("UPDATE automation_executions SET state='cancelled',completed_at=? " +
        "WHERE automation_id=? AND state='queued'", Date.now(), row.automation_id);
      return "已暂停自动化 " + row.automation_id.slice(0, 8) + "。正在运行的任务会完成。";
    }
    if (action === "resume") {
      const automation = this.first("SELECT * FROM automations WHERE automation_id=?", row.automation_id);
      if (automation.state !== "paused") return "这项自动化当前不是暂停状态。";
      if (automation.run_count >= automation.max_runs) return "运行次数已用完，不能恢复。";
      const now = Date.now();
      let nextAt = automation.next_at ?? automation.first_at;
      while (nextAt <= now) {
        if (automation.frequency === "once" && automation.run_count === 0) {
          nextAt = now + 60_000;
          break;
        }
        nextAt = nextAutomationTime(nextAt, automation.frequency, JSON.parse(automation.weekdays));
        if (nextAt === null) return "后续计划已结束，不能恢复。";
      }
      this.sql.exec("UPDATE automations SET state='active',next_at=?,last_error=NULL WHERE automation_id=? AND state='paused'",
        nextAt, row.automation_id);
      return "已恢复自动化 " + row.automation_id.slice(0, 8) + "。下次运行：" +
        new Date(nextAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) + "。";
    }
    this.sql.exec("UPDATE automations SET state='cancelled',next_at=NULL WHERE automation_id=?", row.automation_id);
    this.sql.exec("UPDATE automation_executions SET state='cancelled',completed_at=? " +
      "WHERE automation_id=? AND state='queued'", Date.now(), row.automation_id);
    return "已终止自动化 " + row.automation_id.slice(0, 8) + "。正在运行的任务会完成。";
  }

  enqueueDueAutomation(now = Date.now()) {
    const automation = this.first(
      "SELECT * FROM automations WHERE state='active' AND next_at<=? " +
      "AND NOT EXISTS (SELECT 1 FROM automation_runs ar WHERE ar.automation_id=automations.automation_id " +
      "AND ar.state IN ('queued','running','unknown')) " +
      "AND NOT EXISTS (SELECT 1 FROM automation_executions ae WHERE ae.automation_id=automations.automation_id " +
      "AND ae.state IN ('queued','running')) ORDER BY next_at LIMIT 1", now,
    );
    if (!automation) return null;
    const tool = getAutomationTool(automation.tool_id);
    const config = normalizeAutomationConfig(automation.tool_id, JSON.parse(automation.tool_config));
    if (!tool || tool.version !== automation.tool_version || !config) {
      this.sql.exec(
        "UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE automation_id=? AND state='active'",
        "未注册或配置无效的自动化工具：" + automation.tool_id, automation.automation_id,
      );
      return { automationId: automation.automation_id, toolId: automation.tool_id, failed: true };
    }
    const scheduledFor = automation.next_at;
    const runNumber = automation.run_count + 1;
    let taskId = null, executionId = null;
    if (tool.executor === "github_workflow") {
      const update = this.first("INSERT INTO automation_sequences DEFAULT VALUES RETURNING sequence_id");
      const task = this.enqueueTask(-update.sequence_id, automation.chat_id, config.prompt, automation.model_id, tool.scope ?? "site_v1");
      if (!task) return null;
      taskId = task.task_id;
      this.sql.exec("UPDATE tasks SET automation_id=? WHERE task_id=?", automation.automation_id, taskId);
      this.sql.exec(
        "INSERT INTO automation_runs (automation_id,scheduled_for,run_number,task_id,state) VALUES (?,?,?,?,'queued') " +
        "ON CONFLICT(automation_id,scheduled_for) DO NOTHING",
        automation.automation_id, scheduledFor, runNumber, taskId,
      );
    } else if (tool.executor === "worker") {
      executionId = crypto.randomUUID();
      this.sql.exec(
        "INSERT INTO automation_executions (execution_id,automation_id,scheduled_for,run_number,state) " +
        "VALUES (?,?,?,?, 'queued') ON CONFLICT(automation_id,scheduled_for) DO NOTHING",
        executionId, automation.automation_id, scheduledFor, runNumber,
      );
      if (!this.first("SELECT execution_id FROM automation_executions WHERE execution_id=?", executionId)) return null;
    } else {
      this.sql.exec(
        "UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE automation_id=? AND state='active'",
        "自动化执行器未注册：" + tool.executor, automation.automation_id,
      );
      return { automationId: automation.automation_id, toolId: automation.tool_id, failed: true };
    }
    let nextAt = runNumber >= automation.max_runs
      ? null : nextAutomationTime(scheduledFor, automation.frequency, JSON.parse(automation.weekdays));
    // If the DO was asleep for several schedule windows, run this occurrence once
    // and skip missed windows instead of creating an execution burst.
    while (nextAt !== null && nextAt <= now) {
      nextAt = nextAutomationTime(nextAt, automation.frequency, JSON.parse(automation.weekdays));
    }
    this.sql.exec(
      "UPDATE automations SET run_count=?,next_at=? WHERE automation_id=? AND state='active' AND next_at=?",
      runNumber, nextAt, automation.automation_id, scheduledFor,
    );
    return { automationId: automation.automation_id, taskId, executionId, toolId: tool.id };
  }

  async executeWorkerAutomation(occurrence) {
    if (!occurrence?.executionId) return;
    const claimed = this.first(
      "UPDATE automation_executions SET state='running',started_at=? " +
      "WHERE execution_id=? AND state='queued' RETURNING *",
      Date.now(), occurrence.executionId,
    );
    if (!claimed) return;
    const automation = this.first("SELECT * FROM automations WHERE automation_id=?", claimed.automation_id);
    const tool = getAutomationTool(automation?.tool_id);
    if (automation && automation.state !== "active") {
      this.sql.exec(
        "UPDATE automation_executions SET state='cancelled',completed_at=? WHERE execution_id=? AND state='running'",
        Date.now(), claimed.execution_id,
      );
      if (automation.state === "paused" && automation.run_count === claimed.run_number) {
        this.sql.exec("UPDATE automations SET run_count=MAX(0,run_count-1) WHERE automation_id=? AND state='paused'",
          automation.automation_id);
      }
      return;
    }
    if (!automation || !tool || tool.executor !== "worker" || tool.version !== automation.tool_version) {
      this.sql.exec(
        "UPDATE automation_executions SET state='failed',result=?,completed_at=? WHERE execution_id=? AND state='running'",
        "自动化执行器不可用。", Date.now(), claimed.execution_id,
      );
      if (automation) this.sql.exec(
        "UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE automation_id=?",
        "自动化执行器不可用：" + automation.tool_id, automation.automation_id,
      );
      return;
    }

    let report;
    try {
      const config = normalizeAutomationConfig(automation.tool_id, JSON.parse(automation.tool_config));
      if (!config) throw new TypeError("Invalid stored automation configuration");
      const results = await checkHealthUrls(config.urls);
      report = formatHealthReport(automation.summary, results, Date.now());
    } catch {
      report = "🔎 定时网址巡检失败：" + automation.summary + "\n本次没有发出外部请求；计划已暂停。";
      this.sql.exec(
        "UPDATE automations SET state='failed',next_at=NULL,last_error=? WHERE automation_id=?",
        "巡检配置无效或执行失败", automation.automation_id,
      );
    }

    const delivery = await sendTelegram(this.env, automation.chat_id, report);
    const sent = Number.isSafeInteger(delivery.result?.message_id) && delivery.result.message_id > 0;
    const state = sent ? "sent" : delivery.status === null || delivery.status >= 500 ? "unknown" : "failed";
    this.storage.transactionSync(() => {
      this.sql.exec(
        "UPDATE automation_executions SET state=?,result=?,completed_at=? WHERE execution_id=? AND state='running'",
        state, report.slice(0, 2000), Date.now(), claimed.execution_id,
      );
      this.sql.exec(
        "UPDATE automations SET last_result=?,last_error=CASE WHEN state IN ('failed','cancelled') " +
        "THEN last_error ELSE ? END,state=CASE " +
        "WHEN ? >= max_runs AND state IN ('active','paused') THEN 'completed' ELSE state END WHERE automation_id=?",
        report.slice(0, 500), sent ? null : state === "unknown" ? "Telegram 回执状态待核实" : "Telegram 回执发送失败",
        claimed.run_number, automation.automation_id,
      );
    });
  }

  queuedWorkerAutomation() {
    const execution = this.first(
      "SELECT execution_id FROM automation_executions WHERE state='queued' ORDER BY scheduled_for LIMIT 1",
    );
    return execution ? { executionId: execution.execution_id } : null;
  }

  authorizeAutomation({ taskId, automationId, runId, attempt }) {
    if (!validTaskId(taskId) || !validTaskId(automationId) || !Number.isSafeInteger(runId) || runId <= 0 || attempt !== 1) {
      return { status: 400, error: "Invalid automation run metadata" };
    }
    const task = this.first("SELECT * FROM tasks WHERE task_id=? AND automation_id=?", taskId, automationId);
    if (!task || !["checking", "unknown", "dispatched"].includes(task.dispatch_state) ||
        (task.run_id && task.run_id !== runId)) {
      return { status: 409, error: "Automation task is not eligible for execution" };
    }
    const occurrence = this.first(
      "UPDATE automation_runs SET authorization_claimed=1,workflow_run_id=?,state='running' " +
      "WHERE task_id=? AND automation_id=? AND authorization_claimed=0 AND state IN ('queued','running') " +
      "AND (workflow_run_id IS NULL OR workflow_run_id=?) RETURNING task_id",
      runId, taskId, automationId, runId,
    );
    if (!occurrence) return { status: 409, error: "Automation authorization was already used" };
    if (task.scope === "project_add_modify_v1") this.sql.exec(
      "UPDATE tasks SET project_authorization_claimed=1,prompt=NULL WHERE task_id=?", taskId,
    );
    if (!task.run_id) {
      const assigned = this.first(
        "UPDATE tasks SET run_id=?,prompt=NULL,dispatch_state='dispatched',dispatch_due_at=NULL " +
        "WHERE task_id=? AND automation_id=? AND run_id IS NULL AND dispatch_state IN ('checking','unknown') RETURNING task_id",
        runId, taskId, automationId,
      );
      if (!assigned) return { status: 409, error: "Could not bind automation run" };
    }
    return { ok: true };
  }

  async authorizeProjectWithFallback(data) {
    const initial = this.storage.transactionSync(() => this.authorizeProject(data));
    if (initial.ok || initial.status === 400 || !Number.isSafeInteger(data?.attempt) || data.attempt <= 1) {
      return initial;
    }
    const previousAttempt = data.attempt - 1;
    const candidate = this.storage.transactionSync(() => {
      const task = this.first(
        "SELECT task_id FROM tasks WHERE task_id=? AND run_id=? AND scope='project_add_modify_v1' AND project_authorization_claimed=?",
        data.taskId, data.runId, previousAttempt,
      );
      if (!task) return null;
      const previous = this.first(
        "SELECT conclusion, changed, commit_sha, summary FROM runs WHERE task_id=? AND attempt=?",
        data.taskId, previousAttempt,
      );
      if (previous?.conclusion) return null;
      if (previous && previous.changed === 0 && previous.commit_sha === null &&
          typeof previous.summary === "string" && previous.summary.startsWith("模型调用失败：")) {
        this.recordCompletion({ taskId: data.taskId, runId: data.runId, attempt: previousAttempt, conclusion: "failure" });
        return { resolved: true };
      }
      return { resolved: false };
    });
    if (!candidate) return initial;
    if (candidate.resolved) {
      await this.schedule();
      return this.storage.transactionSync(() => this.authorizeProject(data));
    }
    try {
      const response = await this.githubRequest("", {}, "/actions/runs/" + data.runId + "/attempts/" + previousAttempt);
      if (response.status === 200) {
        const info = await response.json().catch(() => null);
        if (info?.id === data.runId && info?.run_attempt === previousAttempt &&
            info?.status === "completed" && ["failure", "timed_out"].includes(info?.conclusion)) {
          const authorized = this.storage.transactionSync(() => {
            this.recordCompletion({
              taskId: data.taskId, runId: data.runId, attempt: previousAttempt, conclusion: info.conclusion,
            });
            return this.authorizeProject(data);
          });
          await this.schedule();
          return authorized;
        }
      }
    } catch { /* Keep the conservative 409 result when GitHub status cannot be verified. */ }
    return initial;
  }

  authorizeProject({ taskId, runId, attempt }) {
    if (!validTaskId(taskId) || !Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(attempt) || attempt < 1 || attempt > 3) {
      return { status: 400, error: "Invalid project run metadata" };
    }
    if (attempt > 1) {
      const recovered = this.first(
        "UPDATE tasks SET project_authorization_claimed=? WHERE task_id=? AND run_id=? " +
        "AND scope='project_add_modify_v1' AND project_authorization_claimed=? " +
        "AND EXISTS (SELECT 1 FROM runs WHERE runs.task_id=tasks.task_id AND runs.attempt=? " +
        "AND runs.run_id=? AND runs.conclusion IN ('failure','timed_out')) RETURNING task_id",
        attempt, taskId, runId, attempt - 1, attempt - 1, runId,
      );
      return recovered ? { ok: true } : { status: 409, error: "Only the next attempt of a failed project run may recover" };
    }
    // Claim and bind in one SQL statement: neither an overlapping callback nor
    // a Durable Object restart may execute a confirmation a second time.
    const claimed = this.first(
      "UPDATE tasks SET project_authorization_claimed=1,run_id=?,prompt=NULL,dispatch_state='dispatched',dispatch_due_at=NULL " +
      "WHERE task_id=? AND scope='project_add_modify_v1' AND automation_id IS NULL " +
      "AND project_authorization_claimed=0 AND dispatch_state IN ('checking','unknown','dispatched') " +
      "AND (run_id IS NULL OR run_id=?) " +
      "AND NOT EXISTS (SELECT 1 FROM tasks other WHERE other.run_id=? AND other.task_id<>?) " +
      "AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.task_id=tasks.task_id AND conclusion IS NOT NULL) " +
      "RETURNING task_id",
      runId, taskId, runId, runId, taskId,
    );
    return claimed ? { ok: true } : { status: 409, error: "Project confirmation is not available for this run" };
  }

  async sendReminder(reminder) {
    const claimed = this.first(
      "UPDATE reminders SET state='sending',next_at=NULL,tries=tries+1 " +
      "WHERE reminder_id=? AND state='scheduled' AND next_at<=? RETURNING *",
      reminder.reminder_id, Date.now(),
    );
    if (!claimed) return;
    await this.schedule();
    const delivery = await sendTelegram(this.env, claimed.chat_id, "⏰ 提醒：" + claimed.message);
    if (delivery.result?.message_id) {
      this.sql.exec("UPDATE reminders SET state='sent',next_at=NULL WHERE reminder_id=? AND state='sending'",
        claimed.reminder_id);
      return;
    }
    if (delivery.status === 429 && claimed.tries < 2 && delivery.retryAfterMs <= 60 * 60 * 1000) {
      this.sql.exec(
        "UPDATE reminders SET state='scheduled',next_at=? WHERE reminder_id=? AND state='sending'",
        Date.now() + delivery.retryAfterMs, claimed.reminder_id,
      );
      return;
    }
    const state = delivery.status === null || delivery.status >= 500 ? "unknown" : "failed";
    this.sql.exec("UPDATE reminders SET state=?,next_at=NULL WHERE reminder_id=? AND state='sending'",
      state, claimed.reminder_id);
    console.warn("Reminder delivery " + state + " for reminder", claimed.reminder_id);
  }

  async fetch(request) {
    if (new URL(request.url).pathname.startsWith("/bridge/chat/")) return this.localChat.fetch(request);
    if (new URL(request.url).pathname.startsWith("/bridge/images/")) return this.images.fetch(request);
    const data = await request.json();
    this.storage.transactionSync(() => this.cleanupTerminalTasks());
    switch (new URL(request.url).pathname) {
      case "/telegram-update": {
        const result = this.storage.transactionSync(() => this.conversation.receive(data));
        if (result?.deletePreviewBranch) await this.deleteRemotePreviewBranch(result.deletePreviewBranch);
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
      case "/model-usage":
        this.storage.transactionSync(() => this.recordEvolveUsage(data.taskId, data.runId, data.attempt, data.calls));
        return Response.json({ ok: true });
      case "/automation-authorize": {
        const result = this.storage.transactionSync(() => this.authorizeAutomation(data));
        return Response.json(result, { status: result.status ?? 200 });
      }
      case "/project-authorize": {
        const result = await this.authorizeProjectWithFallback(data);
        return Response.json(result, { status: result.status ?? 200 });
      }
      case "/review-ready": {
        const result = this.storage.transactionSync(() => this.recordReviewReady(data));
        if (result.error) return Response.json({ ok: false, error: result.error }, { status: result.status });
        if (result.existing) return Response.json({ ok: true, duplicate: true });
        if (result.supersededMessageId) {
          await removeTelegramButtons(this.env, result.review.chat_id, result.supersededMessageId);
        }
        const review = result.review;
        const isProjectPreview = review.scope === "project_add_modify_v1" && Boolean(review.preview_branch);
        const taskModelId = this.first("SELECT model_id FROM tasks WHERE task_id=?", review.task_id)?.model_id;
        const model = normalizeChatModel(taskModelId) ? chatModelLabel(this.env, taskModelId) : "模型未绑定";
        const paths = JSON.parse(review.files);
        const shown = paths.slice(0, 12).map((name) => "• " + name.slice(0, 80));
        if (paths.length > shown.length) shown.push("…以及另外 " + (paths.length - shown.length) + " 个文件");
        const listing = shown.join("\n");
        const pagesPreview = isProjectPreview ? previewPagesUrl(this.env, review.preview_branch) : null;
        const cardText = isProjectPreview
          ? "🧪 项目预览分支已就绪（第 " + (review.preview_round ?? 1) + " 轮）\n模型：" + model +
            "\n摘要：" + review.summary +
            "\n预览分支：" + review.preview_branch + "（提交 " + (review.preview_commit ?? "").slice(0, 12) + "）" +
            (pagesPreview ? "\n在线预览：" + pagesPreview : "") +
            "\n分支源码：https://github.com/" + this.repo + "/tree/" + review.preview_branch +
            "\n涉及文件：\n" + listing +
            "\n变更预览：\n" + review.preview +
            "\n源运行：https://github.com/" + this.repo + "/actions/runs/" + review.source_run_id +
            "\n\n💬 想继续微调？直接发消息描述修改点，我会在同一预览分支上叠加第 " + ((review.preview_round ?? 1) + 1) +
            " 轮修改；满意后点「✅ 合并上线」（或发 /mergepreview），放弃请点「🗑️ 放弃预览」（或发 /discardpreview）。"
          : "网站补丁需要你审核后才会发布。\n模型：" + model + "\n摘要：" + review.summary +
            "\n涉及文件：\n" + listing +
            "\n补丁预览：\n" + review.preview +
            "\n源运行：https://github.com/" + this.repo + "/actions/runs/" + review.source_run_id +
            "\n\n确认后会启动独立发布任务；如果 main 已变化，发布会安全停止并要求重新生成。";
        const delivery = await sendTelegramReview(this.env, review.chat_id, cardText, review.review_id, { isProjectPreview });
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

  activeProjectPreview(chatId, now = Date.now()) {
    return this.first(
      "SELECT * FROM site_reviews WHERE chat_id=? AND scope='project_add_modify_v1' AND state='pending' " +
      "AND preview_branch IS NOT NULL AND expires_at>? ORDER BY preview_round DESC, created_at DESC, rowid DESC LIMIT 1",
      chatId, now,
    ) ?? null;
  }

  async deleteRemotePreviewBranch(previewBranch) {
    if (!previewBranchPattern.test(previewBranch ?? "") || !this.env.GITHUB_DISPATCH_TOKEN) return;
    try {
      await this.githubRequest("/git/refs/heads/" + previewBranch, { method: "DELETE" }, "");
    } catch { /* Best-effort remote branch cleanup; never block user interactions. */ }
  }

  enqueueTask(updateId, chatId, prompt, modelId, scope = "site_v1", previewBranch = null) {
    const selectedModel = normalizeChatModel(modelId);
    if (!selectedModel) throw new TypeError("A supported model must be selected for every site task");
    if (!["site_v1", "project_add_modify_v1"].includes(scope)) throw new TypeError("Unsupported project permissions");
    if (previewBranch !== null && (scope !== "project_add_modify_v1" || !previewBranchPattern.test(previewBranch))) {
      throw new TypeError("Invalid project preview branch");
    }
    const inserted = this.first(
      "INSERT INTO tasks (task_id, chat_id, update_id, created_at, prompt, model_id, scope, preview_branch, dispatch_state, dispatch_due_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?) ON CONFLICT(update_id) DO NOTHING RETURNING task_id",
      crypto.randomUUID(), chatId, updateId, Date.now(), prompt, selectedModel, scope, previewBranch, Date.now(),
    );
    if (!inserted) return null;
    let supersededMessageId = null;
    if (previewBranch) {
      const prior = this.first(
        "UPDATE site_reviews SET state='superseded',dispatch_due_at=NULL " +
        "WHERE chat_id=? AND preview_branch=? AND state='pending' RETURNING message_id",
        chatId, previewBranch,
      );
      supersededMessageId = prior?.message_id ?? null;
    }
    return { task_id: inserted.task_id, ...(supersededMessageId ? { supersededMessageId } : {}) };
  }

  cleanupTerminalTasks(now = Date.now()) {
    const cutoff = now - terminalTaskRetentionMs;
    const oldAutomations = this.sql.exec(
      "SELECT automation_id FROM automations WHERE created_at<? AND state IN ('completed','cancelled','failed') " +
      "ORDER BY created_at LIMIT ?", now - automationRetentionMs, terminalCleanupBatchSize,
    ).toArray();
    for (const { automation_id: automationId } of oldAutomations) {
      this.sql.exec("DELETE FROM automation_runs WHERE automation_id=?", automationId);
      this.sql.exec("DELETE FROM automation_executions WHERE automation_id=?", automationId);
      this.sql.exec("DELETE FROM automations WHERE automation_id=?", automationId);
    }
    const oldReminders = this.sql.exec(
      "SELECT reminder_id FROM reminders WHERE created_at < ? AND state IN ('sent','cancelled','failed','unknown') " +
      "ORDER BY created_at LIMIT ?", cutoff, terminalCleanupBatchSize,
    ).toArray();
    for (const { reminder_id: reminderId } of oldReminders) {
      this.sql.exec("DELETE FROM reminders WHERE reminder_id=?", reminderId);
    }
    const oldReviews = this.sql.exec(
      "SELECT task_id FROM site_reviews WHERE created_at < ? AND state IN ('published','cancelled','expired','failed','superseded') " +
      "AND (notify_state IS NULL OR notify_state IN ('sent','failed','uncertain')) " +
      "ORDER BY created_at LIMIT ?", cutoff, terminalCleanupBatchSize,
    ).toArray();
    for (const { task_id: taskId } of oldReviews) {
      this.sql.exec("DELETE FROM site_reviews WHERE task_id=?", taskId);
    }
    const candidates = this.sql.exec(
      "SELECT t.task_id FROM tasks t WHERE t.created_at < ? " +
      "AND t.dispatch_state IN ('dispatched', 'failed', 'unknown') " +
      "AND NOT EXISTS (SELECT 1 FROM site_reviews sr WHERE sr.task_id=t.task_id) " +
      "AND NOT EXISTS (SELECT 1 FROM automation_runs ar WHERE ar.task_id=t.task_id) " +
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
    return candidates.length + oldReminders.length + oldAutomations.length;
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
    const task = this.first("SELECT * FROM tasks WHERE task_id=?", taskId);
    if (!task || task.run_id !== sourceRunId || task.dispatch_state !== "dispatched" ||
        (isProjectPreview && (task.scope !== "project_add_modify_v1" || (task.preview_branch && task.preview_branch !== previewBranch)))) {
      return { status: 409, error: "Review does not match the active task" };
    }
    const existing = this.first("SELECT source_run_id,source_attempt,artifact_id FROM site_reviews WHERE task_id=?", taskId);
    if (existing) {
      return existing.source_run_id === sourceRunId && existing.source_attempt === attempt && existing.artifact_id === artifactId
        ? { existing: true } : { status: 409, error: "Task already has a review" };
    }
    let supersededMessageId = null;
    let previewRound = 1;
    if (isProjectPreview) {
      const priorCount = this.first(
        "SELECT COUNT(*) AS n FROM site_reviews WHERE chat_id=? AND preview_branch=?",
        task.chat_id, previewBranch,
      )?.n ?? 0;
      previewRound = priorCount + 1;
      const priorPending = this.first(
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
    return { review: this.first("SELECT * FROM site_reviews WHERE task_id=?", taskId), supersededMessageId };
  }

  reviewAction(update) {
    const review = this.first("SELECT * FROM site_reviews WHERE review_id=?", update.proposalId);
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
    const claimed = this.first(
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
    const claimed = this.first(
      "UPDATE site_reviews SET state='dispatching',dispatch_due_at=? WHERE task_id=? AND state='pending' AND expires_at>? RETURNING task_id",
      Date.now(), active.task_id, Date.now(),
    );
    if (!claimed) return { reply: "当前预览已失效或正在合并中。" };
    return {
      reply: "已确认合并预览分支 " + active.preview_branch + "（第 " + (active.preview_round ?? 1) + " 轮），正在做主干校验并发布上线，完成后会发回执。",
      ...(active.message_id ? { removeMessageId: active.message_id } : {}),
    };
  }

  async schedule() {
    const dueTimes = [
      this.first("SELECT MIN(dispatch_due_at) AS next FROM tasks")?.next,
      this.first("SELECT MIN(notify_due_at) AS next FROM runs")?.next,
      this.first("SELECT MIN(dispatch_due_at) AS next FROM site_reviews")?.next,
      this.first("SELECT MIN(notify_due_at) AS next FROM site_reviews")?.next,
      this.first("SELECT MIN(expires_at) AS next FROM site_reviews WHERE state='pending'")?.next,
      this.first("SELECT MIN(next_at) AS next FROM reminders WHERE state='scheduled'")?.next,
      this.first("SELECT MIN(a.next_at) AS next FROM automations a WHERE a.state='active' AND NOT EXISTS (" +
        "SELECT 1 FROM automation_runs ar WHERE ar.automation_id=a.automation_id " +
        "AND ar.state IN ('queued','running','unknown')) AND NOT EXISTS (" +
        "SELECT 1 FROM automation_executions ae WHERE ae.automation_id=a.automation_id " +
        "AND ae.state IN ('queued','running'))")?.next,
      this.first("SELECT MIN(scheduled_for) AS next FROM automation_executions WHERE state='queued'")?.next,
    ].filter(Number.isFinite);
    const taskDue = dueTimes.length ? Math.min(...dueTimes) : null;
    const next = Math.min(taskDue ?? Infinity, this.conversation.head()?.due_at ?? Infinity, this.images.nextDue() ?? Infinity, this.localChat.nextDue() ?? Infinity);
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
      "UPDATE tasks SET run_id = ?, prompt = NULL, dispatch_state = 'dispatched', dispatch_due_at = NULL " +
      "WHERE task_id = ? AND run_id IS NULL AND dispatch_state IN ('checking', 'unknown') RETURNING task_id",
      runId, taskId,
    );
    if (assigned?.task_id) this.sql.exec("UPDATE automation_runs SET state='running' WHERE task_id=? AND state='queued'", taskId);
    return assigned?.task_id ?? null;
  }

  failAutomationTask(taskId, reason, state = "failure") {
    const scheduled = this.first(
      "SELECT automation_id FROM automation_runs WHERE task_id=?", taskId,
    );
    if (!scheduled) return;
    this.sql.exec("UPDATE automation_runs SET state=?,conclusion=? WHERE task_id=?", state, reason, taskId);
    this.sql.exec("UPDATE automations SET state='failed',next_at=NULL,last_error=? " +
      "WHERE automation_id=? AND state IN ('active','paused')", reason.slice(0, 300), scheduled.automation_id);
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

    const automation = this.first(
      "SELECT ar.automation_id,ar.run_number,a.max_runs FROM automation_runs ar " +
      "JOIN automations a USING(automation_id) WHERE ar.task_id=?", matchedTask,
    );
    if (automation) {
      this.sql.exec("UPDATE automation_runs SET state=?,conclusion=? WHERE task_id=?",
        conclusion === "success" ? "success" : "failure", conclusion, matchedTask);
      if (conclusion !== "success") {
        this.sql.exec("UPDATE automations SET state='failed',next_at=NULL,last_error=? " +
          "WHERE automation_id=? AND state IN ('active','paused')", "GitHub Actions " + conclusion, automation.automation_id);
      } else if (automation.run_number >= automation.max_runs) {
        this.sql.exec("UPDATE automations SET state='completed',next_at=NULL,last_error=NULL " +
          "WHERE automation_id=? AND state IN ('active','paused')", automation.automation_id);
      }
    }

    if (conclusion !== "success") {
      const failedTask = this.first("SELECT chat_id,preview_branch FROM tasks WHERE task_id=?", matchedTask);
      if (failedTask?.preview_branch) {
        const latestSuperseded = this.first(
          "SELECT task_id FROM site_reviews WHERE chat_id=? AND preview_branch=? AND state='superseded' AND expires_at>? " +
          "ORDER BY preview_round DESC, created_at DESC, rowid DESC LIMIT 1",
          failedTask.chat_id, failedTask.preview_branch, Date.now(),
        );
        if (latestSuperseded) {
          this.sql.exec("UPDATE site_reviews SET state='pending' WHERE task_id=? AND state='superseded'", latestSuperseded.task_id);
        }
      }
    }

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
            "\n站点：" + this.env.SITE_URL + "\n提交：" + (review.commit_sha ?? "").slice(0, 12) + "\n运行记录：" + runUrl
          : modelLine + "补丁发布工作流成功，提交摘要暂不可用，站点通常约 20–30 秒生效。\n站点：" +
            this.env.SITE_URL + "\n运行记录：" + runUrl;
      }
    } else {
      const labels = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
      text = modelLine + (isProjectPreview ? "项目预览合并任务" : "已审核补丁的发布任务") + (labels[review.publish_conclusion] ?? "未完成") +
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
      this.failAutomationTask(task.task_id, "模型选择缺失");
      await this.schedule();
      return;
    }
    const savedPrompt = task.prompt;
    const retries = task.dispatch_retries ?? 0;
    // Persist the ambiguous state before POST. A crash here must lead to a lookup, never another POST.
    this.sql.exec(
      "UPDATE tasks SET dispatch_state = 'checking', prompt = NULL, dispatch_due_at = ? WHERE task_id = ?",
      Date.now() + dispatchTimeoutMs + reconcileDelaysMs[0], task.task_id,
    );
    await this.schedule();

    // Reserve the dispatch before any asynchronous crypto work so a second alarm
    // can only reconcile this task; it can never issue another workflow_dispatch.
    const automationGrant = task.automation_id
      ? await signAutomationGrant(this.env.TASK_RESULT_SECRET, task.task_id, task.automation_id, modelId, savedPrompt, task.scope)
      : null;
    const projectGrant = task.scope === "project_add_modify_v1" && !task.automation_id
      ? await signProjectConfirmation(this.env.TASK_RESULT_SECRET, task.task_id, modelId, savedPrompt, task.preview_branch ?? null)
      : null;
    if ((task.automation_id && !automationGrant) ||
        (task.scope === "project_add_modify_v1" && !task.automation_id && !projectGrant)) {
      this.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE tasks SET dispatch_state='failed',prompt=NULL,dispatch_due_at=NULL " +
          "WHERE task_id=? AND dispatch_state='checking'", task.task_id,
        );
        this.sql.exec(
          "INSERT INTO runs (task_id,attempt,conclusion,summary,notify_state,notify_due_at) " +
          "VALUES (?,0,'dispatch_failed',?,'queued',?) ON CONFLICT(task_id,attempt) DO NOTHING",
          task.task_id, "自动化授权签名配置缺失。", Date.now(),
        );
        this.failAutomationTask(task.task_id, "授权签名配置缺失");
      });
      await this.schedule();
      return;
    }

    let response;
    try {
      response = await this.githubRequest("/dispatches", {
        method: "POST",
        body: JSON.stringify({ ref: "main", inputs: {
          prompt: savedPrompt, task_id: task.task_id, model_id: modelId,
          ...(task.scope === "project_add_modify_v1" ? { scope: task.scope } : {}),
          ...(projectGrant ? { project_grant: projectGrant } : {}),
          ...(task.preview_branch ? { preview_branch: task.preview_branch } : {}),
          ...(task.automation_id ? { automation_id: task.automation_id, auto_grant: automationGrant } : {}),
        } }),
      });
    } catch {
      return; // The scheduled lookup handles an unknown POST outcome.
    }

    if (response.ok) {
      const info = await response.json().catch(() => null);
      if (Number.isSafeInteger(info?.workflow_run_id) && info.workflow_run_id > 0) {
        this.storage.transactionSync(() => this.bindRun(task.task_id, info.workflow_run_id));
      }
    } else if (response.status === 429 && retries < 2 && typeof savedPrompt === "string") {
      const retryHeader = response.headers.get("Retry-After");
      const parsedDelay = retryHeader && /^\d+$/.test(retryHeader.trim()) ? Number(retryHeader) * 1000 : NaN;
      const backoffMs = Number.isFinite(parsedDelay) ? Math.min(60_000, Math.max(5_000, parsedDelay)) : 5_000 * (retries + 1);
      this.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE tasks SET dispatch_state='queued',prompt=?,dispatch_retries=?,dispatch_due_at=? " +
          "WHERE task_id=? AND dispatch_state='checking' AND run_id IS NULL",
          savedPrompt, retries + 1, Date.now() + backoffMs, task.task_id,
        );
      });
      await this.schedule();
    } else if (response.status >= 500 && retries < 3 && typeof savedPrompt === "string") {
      // 429 and 5xx share one bounded counter (max 3 re-dispatches); every 5xx retry is reconciled first.
      // Retain prompt for one reconciled retry: reconcile verifies no run was created before re-queueing.
      this.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE tasks SET prompt=?,dispatch_retries=? WHERE task_id=? AND dispatch_state='checking' AND run_id IS NULL",
          savedPrompt, retries + 1, task.task_id,
        );
      });
    } else if ((response.status >= 400 && response.status < 500 && response.status !== 408) ||
        response.status === 429 || (response.status >= 500 && retries >= 3)) {
      this.storage.transactionSync(() => {
        const failed = this.first(
          "UPDATE tasks SET dispatch_state = 'failed', prompt = NULL, dispatch_due_at = NULL " +
          "WHERE task_id = ? AND dispatch_state = 'checking' AND run_id IS NULL RETURNING task_id", task.task_id,
        );
        if (failed) {
          this.sql.exec(
            "INSERT INTO runs (task_id, attempt, conclusion, summary, notify_state, notify_due_at) " +
            "VALUES (?, 0, 'dispatch_failed', ?, 'queued', ?) ON CONFLICT(task_id, attempt) DO NOTHING",
            task.task_id, "HTTP " + response.status, Date.now(),
          );
          this.failAutomationTask(task.task_id, "GitHub dispatch HTTP " + response.status);
        }
      });
      await this.schedule();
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
    let lookupSucceeded = false;
    try {
      const response = await this.githubRequest("/runs?" + query);
      if (response.ok) {
        lookupSucceeded = true;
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
    } else if (lookupSucceeded && matches.length === 0 && typeof task.prompt === "string" && task.prompt.length > 0) {
      // A preceding 5xx dispatch retained its prompt; GitHub confirmed zero runs exist, so re-dispatch once.
      this.storage.transactionSync(() => {
        this.sql.exec(
          "UPDATE tasks SET dispatch_state='queued',checks=0,dispatch_due_at=? " +
          "WHERE task_id=? AND dispatch_state='checking' AND run_id IS NULL",
          Date.now() + 2_000, task.task_id,
        );
      });
      await this.schedule();
    } else if (task.checks + 1 >= reconcileDelaysMs.length) {
      const unresolved = this.first(
        "UPDATE tasks SET dispatch_state = 'unknown', prompt = NULL, dispatch_due_at = NULL " +
        "WHERE task_id = ? AND dispatch_state = 'checking' RETURNING task_id", task.task_id,
      );
      if (unresolved) {
        console.warn("Could not reconcile GitHub dispatch for task", task.task_id);
        this.storage.transactionSync(() => {
          if (task.automation_id) {
            this.sql.exec("UPDATE automation_runs SET state='unknown',conclusion='dispatch_unknown' WHERE task_id=?", task.task_id);
            this.sql.exec("UPDATE automations SET state='failed',next_at=NULL,last_error=? " +
              "WHERE automation_id=? AND state IN ('active','paused')", "派发结果无法核实", task.automation_id);
            this.sql.exec(
              "INSERT INTO runs (task_id,attempt,conclusion,summary,notify_state,notify_due_at) " +
              "VALUES (?,0,'dispatch_failed',?,'queued',?) ON CONFLICT(task_id,attempt) DO NOTHING",
              task.task_id, "自动化派发结果无法核实，已停止后续运行。", Date.now(),
            );
          } else {
            this.sql.exec(
              "INSERT INTO runs (task_id,attempt,conclusion,summary,notify_state,notify_due_at) " +
              "VALUES (?,0,'dispatch_failed',?,'queued',?) ON CONFLICT(task_id,attempt) DO NOTHING",
              task.task_id, "派发结果超时无法核实，请先查看 GitHub Actions 是否已启动，避免重复提交", Date.now(),
            );
          }
        });
        await this.schedule();
      }
    }
  }

  notification(run) {
    const runUrl = "https://github.com/" + this.repo + "/actions/runs/" + run.run_id;
    const model = normalizeChatModel(run.task_model_id)
      ? chatModelLabel(this.env, run.task_model_id) : "模型未绑定";
    const nextRun = Number.isSafeInteger(run.automation_next_at)
      ? new Date(run.automation_next_at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : null;
    const automationLine = run.automation_id
      ? "定时自动化：" + (run.automation_summary || run.automation_id.slice(0, 8)) +
        " · 第 " + run.automation_run_number + "/" + run.automation_max_runs + " 次" +
        (run.conclusion !== "success" ? " · 已停止后续运行"
          : run.automation_state === "active" && nextRun ? " · 下次：" + nextRun : "") + "\n"
      : "";
    const modelLine = "模型：" + model + "\n" + automationLine;
    if (run.conclusion === "dispatch_failed") return modelLine + "GitHub 派发失败（" + run.summary + "）。";
    if (run.conclusion === "success") {
      if (run.changed === 0) return modelLine + "本次无改动。\n运行记录：" + runUrl;
      if (run.changed === 1) {
        if (run.task_scope === "project_add_modify_v1") {
          return modelLine + "项目代码已通过检查并推送。若本次修改了 Worker，其部署也已通过；静态站点部署可能仍在 Cloudflare Pages 构建中。\n" +
            (run.summary || "摘要暂不可用") + "\n提交：" + run.commit_sha.slice(0, 12) + "\n运行记录：" + runUrl;
        }
        return modelLine + "代码已推送，通常约 20–30 秒生效。\n" +
          (run.summary || "摘要暂不可用") + "\n站点：" + this.env.SITE_URL +
          "\n提交：" + run.commit_sha.slice(0, 12) + "\n运行记录：" + runUrl;
      }
      return modelLine + "GitHub Actions 已成功，改动摘要暂不可用。\n运行记录：" + runUrl;
    }

    const descriptions = { failure: "失败", cancelled: "已取消", timed_out: "超时" };
    return modelLine + "GitHub Actions " + (descriptions[run.conclusion] ?? run.conclusion) + "。\n" +
      (run.summary?.startsWith("模型调用失败：") ? run.summary + "\n" : "") +
      (run.task_scope === "project_add_modify_v1" && ["failure", "timed_out"].includes(run.conclusion)
        ? "若本次保存了阶段检查点，可在运行页面选择 Re-run failed jobs 续跑；沿用原模型与总预算，最多 3 次运行尝试。\n" : "") + "运行记录：" + runUrl;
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
      this.storage.transactionSync(() => this.localChat.expire());
      this.storage.transactionSync(() => this.cleanupTerminalTasks());
      // Resume a persisted queue item first. A DO restart can happen after the
      // schedule advanced but before the queued worker action was claimed.
      let automationOccurrence = this.queuedWorkerAutomation();
      if (!automationOccurrence) {
        automationOccurrence = this.storage.transactionSync(() => this.enqueueDueAutomation());
      }
      if (automationOccurrence?.executionId) await this.executeWorkerAutomation(automationOccurrence);
      const run = this.first(
        "SELECT runs.*, tasks.chat_id, tasks.model_id AS task_model_id, tasks.scope AS task_scope, a.automation_id, " +
        "a.summary AS automation_summary, ar.run_number AS automation_run_number, a.max_runs AS automation_max_runs, " +
        "a.next_at AS automation_next_at, a.state AS automation_state " +
        "FROM runs JOIN tasks USING(task_id) LEFT JOIN automations a ON a.automation_id=tasks.automation_id " +
        "LEFT JOIN automation_runs ar ON ar.task_id=tasks.task_id " +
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

      const reminder = this.first(
        "SELECT * FROM reminders WHERE state='scheduled' AND next_at <= ? ORDER BY next_at LIMIT 1", Date.now(),
      );
      if (reminder) await this.sendReminder(reminder);

      if (!run && !reviewNotice && !task && !reviewDispatch && !expired && !reminder && !automationOccurrence) {
        if ((this.images.nextDue() ?? Infinity) <= Date.now()) await this.images.processProgress();
        else await this.conversation.process();
      }
    } finally {
      await this.schedule();
    }
  }
}
