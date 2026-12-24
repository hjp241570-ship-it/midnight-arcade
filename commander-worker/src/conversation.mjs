import { draftReply, ModelReplyError } from "./llm.mjs";
import { chatModelConfig, chatModelLabel, chatModelOptions, defaultChatModel, normalizeChatModel } from "./chat-models.mjs";
import { removeTelegramButtons, sendTelegram } from "./telegram.mjs";
import { executeConfirmedTool, proposalText } from "./tool-registry.mjs";
import { buildModelContext } from "./model-context.mjs";
import { imageDownloadBudgetMs, loadTelegramImage, MediaError } from "./telegram-media.mjs";
import { localMessages, localOfflineReply } from "./local-chat.mjs";

const updateRetentionMs = 7 * 24 * 60 * 60 * 1000;
const fallbackReply = "暂时无法生成回复，请稍后再试。";
const expiredReply = "这份提案已失效，请以最新的提案为准。";
const confirmedReply = "已开始执行，完成后会发回执。";
const cancelledReply = "已取消待确认修改。";
const historyInput = (job) => job.image ? "[图片消息；原图未保留，仅保留文字和识别摘要] " + job.user_text : job.user_text;
const helpReply = [
  "我是 Midnight Arcade 助手。可以聊游戏点子、回答问题，或者帮你起草网站修改。",
  "想改网站时，直接描述需求，例如「把赛车游戏改成暗黑风，保留触屏操作」。收到提案后，点「确认推送修改」才会开始执行，也可以点「取消」。",
  "看图：发送单张照片、JPEG/PNG/WebP 图片文件，或回复图片并发送问题。可以附说明；每张最多 4 MiB，暂不支持相册、动图和视频。当前图片输入接到 sol、sol62、fangzhou、fangzhou62、fangzhou63、astra、astra63，实际支持情况以服务商为准；DeepSeek 暂未接入。识图失败会说明原因，图片不会自动执行任何修改。",
  "本地生图：/draw 中文画面描述（1024），/preview 中文描述（768 预览）。例如 /preview 雨窗边的一只橘猫。电脑、ComfyUI 和生图桥接程序需要保持运行；图片完成后会发回这里。此命令直接生图，不调用聊天模型或修改网站。",
  "/model 查看或切换聊天模型，支持 DeepSeek、sol、sol62、fangzhou、fangzhou62、fangzhou63、astra、astra63、local（本地 Qwen）。本地目前提供文字聊天，不执行工具；电脑离线不会切收费模型。切换保留对话历史，未确认修改提案会失效。",
  "/usage 查看近 30 天聊天与改站模型 token 用量。这里只统计服务商返回的 token，不估算费用。",
  "/tasks 查看最近的网站修改和生图任务，/task 完整任务ID 查看详情；有待合并的项目预览分支时可用 /mergepreview 一键合并上线、/discardpreview 放弃预览（也可直接发消息在同一预览分支上继续多轮追改）。",
  "/reminders [页码] 查看提醒，/cancelreminder 提醒ID 取消提醒。提醒只能设置在 1 分钟至 30 天之后。",
  "/automations 查看定时自动化，/pauseautomation ID 暂停，/resumeautomation ID 恢复，/deleteautomation ID 终止。可以一次安排多项任务，检查完整清单后一次确认；保存后各项按自己的计划自动运行并独立管理，无需逐次确认。每项最多 30 次，每个聊天最多 5 项活动计划。",
  "/status 查看待确认提案和执行状态\n/clear 清空对话历史和待确认提案\n/help 查看这份说明",
].join("\n\n");

export class Conversation {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS chat_state (" +
      "chat_id INTEGER PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, " +
      "history TEXT NOT NULL DEFAULT '[]', proposal TEXT)",
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS telegram_updates (" +
      "update_id INTEGER PRIMARY KEY, chat_id INTEGER NOT NULL, received_at INTEGER NOT NULL, " +
      "state TEXT NOT NULL DEFAULT 'done', due_at INTEGER, epoch INTEGER, revision INTEGER, " +
      "user_text TEXT, reply TEXT, proposal_id TEXT)",
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS telegram_pending ON telegram_updates(received_at, update_id) WHERE due_at IS NOT NULL",
    );
    const updateColumns = this.sql.exec("PRAGMA table_info(telegram_updates)").toArray().map(({ name }) => name);
    if (!updateColumns.includes("model_id")) {
      this.sql.exec("ALTER TABLE telegram_updates ADD COLUMN model_id TEXT");
    }
    if (!updateColumns.includes("image")) {
      // Persist Telegram references only. Image bytes exist only during a model request.
      this.sql.exec("ALTER TABLE telegram_updates ADD COLUMN image TEXT");
    }
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS chat_model_settings (chat_id INTEGER PRIMARY KEY, " +
      "model_id TEXT NOT NULL DEFAULT 'sol', menu_id TEXT)",
    );
  }

  head() {
    return this.store.first(
      "SELECT * FROM telegram_updates WHERE due_at IS NOT NULL ORDER BY received_at, update_id LIMIT 1",
    );
  }

  chat(chatId) {
    const row = this.store.first("SELECT * FROM chat_state WHERE chat_id = ?", chatId);
    const proposal = JSON.parse(row.proposal);
    if (proposal && !proposal.toolId && typeof proposal.prompt === "string") {
      proposal.toolId = "site_edit";
      proposal.toolVersion = 1;
      proposal.input = { prompt: proposal.prompt };
    }
    return { ...row, history: JSON.parse(row.history), proposal };
  }

  receive(update) {
    const { updateId, chatId, kind } = update;
    const now = Date.now();
    this.sql.exec(
      "DELETE FROM telegram_updates WHERE state = 'done' AND received_at < ?", now - updateRetentionMs,
    );
    // Preserve phase 1 deduplication for admitted tasks when switching the public intake.
    if (this.store.first("SELECT update_id FROM tasks WHERE update_id = ?", updateId)) return {};
    const admitted = this.store.first(
      "INSERT INTO telegram_updates (update_id, chat_id, received_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(update_id) DO NOTHING RETURNING update_id", updateId, chatId, now,
    );
    if (!admitted) return {};

    this.sql.exec("INSERT INTO chat_state (chat_id) VALUES (?) ON CONFLICT DO NOTHING", chatId);
    const chat = this.chat(chatId);
    if (kind === "callback") {
      if (update.action === "model") return this.selectModel(update, chat, update.modelId);
      if (update.action.startsWith("review_")) return this.store.reviewAction(update);
      if (update.action.startsWith("img_")) return this.store.images.callback(update);
      return this.confirmOrCancel(update, chat, update.action);
    }
    if (update.mediaError) return { reply: update.mediaError };
    // Captions are image questions, never slash commands or confirmation actions.
    if (update.image) return this.queueMessage(update, chat);
    const modelCommand = /^\/model(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(update.text);
    if (modelCommand) {
      const requested = (modelCommand[1] ?? "").trim();
      return requested ? this.selectModel(update, chat, requested) : this.modelMenu(chat);
    }
    const draw = /^\/(draw|preview)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(update.text);
    if (draw) return this.store.images.enqueue(update, (draw[2] ?? "").trim(), draw[1].toLowerCase() === "preview" ? "preview" : "standard");
    const taskCommand = /^\/task(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(update.text);
    if (taskCommand) return { reply: this.store.taskDetails(chatId, taskCommand[1] ?? null) };
    const remindersCommand = /^\/reminders(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(update.text);
    if (remindersCommand) {
      return { reply: this.store.reminderList(chatId, remindersCommand[1] ?? "1") };
    }
    const cancelReminderCommand = /^\/cancelreminder(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(update.text);
    if (cancelReminderCommand) {
      const reminderId = cancelReminderCommand[1];
      return { reply: reminderId
        ? this.store.cancelReminder(chatId, reminderId.toLowerCase())
        : "用法：/cancelreminder 提醒ID。发送 /reminders 查看提醒 ID。" };
    }
    const automationsCommand = /^\/automations(?:@[A-Za-z0-9_]+)?$/i.exec(update.text);
    if (automationsCommand) return { reply: this.store.automationList(chatId) };
    const automationCommand = /^\/(pauseautomation|resumeautomation|deleteautomation)(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?$/i.exec(update.text);
    if (automationCommand) {
      const [, command, automationId] = automationCommand;
      if (!automationId) return { reply: "用法：/" + command.toLowerCase() + " 自动化ID。发送 /automations 查看 ID。" };
      const action = command.toLowerCase() === "pauseautomation" ? "pause"
        : command.toLowerCase() === "resumeautomation" ? "resume" : "delete";
      return { reply: this.store.setAutomationState(chatId, automationId.toLowerCase(), action) };
    }

    switch (update.text) {
      case "/push":
        return this.confirmOrCancel(update, chat, "confirm");
      case "/mergepreview":
        return this.store.previewCommand(chatId, "merge");
      case "/discardpreview":
        return this.store.previewCommand(chatId, "discard");
      case "/cancel":
        return this.cancel(chat);
      case "/reset":
      case "/clear":
        this.store.localChat.cancelChat(chatId);
        this.sql.exec(
          "UPDATE chat_state SET history = '[]', proposal = NULL, epoch = epoch + 1, revision = revision + 1 " +
          "WHERE chat_id = ?", chatId,
        );
        this.sql.exec(
          "UPDATE telegram_updates SET state = 'done', due_at = NULL, user_text = NULL, image = NULL, reply = NULL, proposal_id = NULL " +
          "WHERE chat_id = ? AND due_at IS NOT NULL", chatId,
        );
        return { reply: "已清空对话历史和待确认提案。", removeMessageId: chat.proposal?.messageId };
      case "/status":
        return { reply: this.status(chat) };
      case "/tasks":
        return { reply: this.store.taskList(chat.chat_id) };
      case "/usage":
        return { reply: this.usage(chat.chat_id) };
      case "/help":
        return { reply: helpReply };
      default:
        return this.queueMessage(update, chat);
    }
  }

  queueMessage(update, chat) {
    const local = this.selectedModel(update.chatId) === "local";
    if (local) {
      if (update.image) return { reply: "本地 Qwen 当前只支持文字聊天。看图请手动切换 sol、sol62、fangzhou、fangzhou62、fangzhou63、astra 或 astra63。" };
      if (!this.store.localChat.online()) return { reply: localOfflineReply };
      try { localMessages(update.text); } catch (cause) { return { reply: cause.message }; }
    }
    const revision = chat.revision + 1;
    this.sql.exec("UPDATE chat_state SET revision = ? WHERE chat_id = ?", revision, update.chatId);
    this.store.localChat.cancelChat(update.chatId, true);
    this.sql.exec(
      "UPDATE telegram_updates SET state = 'queued', due_at = ?, epoch = ?, revision = ?, user_text = ?, model_id = ?, image = ? " +
      "WHERE update_id = ?", Date.now(), chat.epoch, revision, update.text, this.selectedModel(update.chatId),
      update.image ? JSON.stringify(update.image) : null, update.updateId,
    );
    return { removeMessageId: this.currentProposal(chat)?.messageId,
      ...(update.image ? { reply: "收到图片，正在识别，请稍候。" } : local
        ? { reply: "已交给本地 Qwen。生图或其它模型占用显存时会等待；不会切换收费模型。" } : {}) };
  }

  selectedModel(chatId) {
    const settings = this.store.first("SELECT model_id FROM chat_model_settings WHERE chat_id = ?", chatId);
    return normalizeChatModel(settings?.model_id) ?? defaultChatModel;
  }

  modelMenu(chat) {
    const menuId = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO chat_model_settings (chat_id, model_id, menu_id) VALUES (?, ?, ?) " +
      "ON CONFLICT(chat_id) DO UPDATE SET menu_id = excluded.menu_id",
      chat.chat_id, this.selectedModel(chat.chat_id), menuId,
    );
    const options = chatModelOptions(this.store.env);
    return {
      reply: "当前聊天模型：" + chatModelLabel(this.store.env, this.selectedModel(chat.chat_id)) +
        "\n选择下方模型，或发送 /model sol、/model sol62、/model fangzhou62、/model fangzhou63、/model astra、/model astra63、/model fangzhou、/model deepseek、/model local。\n" + this.store.localChat.status() +
        (options.some(({ configured }) => !configured) ? "\n标为未配置的模型需要先配置对应服务或本地配对。" : ""),
      reply_markup: { inline_keyboard: options.map(({ id, model, configured }) => [{
        text: (id === "local" ? "本地 Qwen 7B" : chatModelLabel(this.store.env, id)) + (configured ? "" : "（未配置）"), callback_data: "model:" + id + ":" + menuId,
      }]) },
    };
  }

  selectModel(update, chat, requested) {
    const modelId = normalizeChatModel(requested);
    const isButton = update.kind === "callback";
    if (isButton) {
      const settings = this.store.first("SELECT menu_id FROM chat_model_settings WHERE chat_id = ?", update.chatId);
      if (!settings?.menu_id || settings.menu_id !== update.menuId) {
        return { reply: "这个模型菜单已失效，请重新发送 /model。" };
      }
    }
    if (!modelId) return { reply: "未知聊天模型。请发送 /model 查看选项。" };
    const config = chatModelConfig(this.store.env, modelId);
    if (config.available === false) return { reply: "当前贾维斯凭据尚未验证可用 6.2 Sol，请选择 /model fangzhou62；当前模型保持原选择。" };
    if (typeof config.apiKey !== "string" || !config.apiKey.trim()) {
      return { reply: "该聊天模型尚未配置 " + config.secretName + "，当前模型保持原选择。" };
    }
    const previous = this.selectedModel(update.chatId);
    this.sql.exec(
      "INSERT INTO chat_model_settings (chat_id, model_id, menu_id) VALUES (?, ?, NULL) " +
      "ON CONFLICT(chat_id) DO UPDATE SET model_id = excluded.model_id, menu_id = NULL",
      update.chatId, modelId,
    );
    const removeMessageIds = isButton ? [update.messageId] : [];
    if (previous !== modelId) {
      this.store.localChat.cancelChat(update.chatId);
      if (chat.proposal?.messageId) removeMessageIds.push(chat.proposal.messageId);
      this.sql.exec(
        "UPDATE chat_state SET proposal = NULL, epoch = epoch + 1, revision = revision + 1 WHERE chat_id = ?",
        update.chatId,
      );
      this.sql.exec(
        "UPDATE telegram_updates SET state = 'done', due_at = NULL, user_text = NULL, image = NULL, reply = NULL, proposal_id = NULL " +
        "WHERE chat_id = ? AND due_at IS NOT NULL", update.chatId,
      );
    }
    return {
      reply: (previous === modelId ? "当前已使用：" : "已切换聊天模型：") + config.model +
        (previous !== modelId ? "。对话历史已保留，旧的待确认提案和未发送回复已失效。" : "。") +
        (modelId === "local" ? "\n当前仅文字聊天；" + this.store.localChat.status() : ""),
      ...(removeMessageIds.length ? { removeMessageIds: [...new Set(removeMessageIds)] } : {}),
      announce: isButton,
    };
  }

  currentProposal(chat) {
    const proposal = chat.proposal;
    return proposal?.revision === chat.revision && proposal.messageId ? proposal : null;
  }

  confirmOrCancel(update, chat, action) {
    const proposal = this.currentProposal(chat);
    const isButton = update.kind === "callback";
    if (isButton && (!proposal || proposal.id !== update.proposalId || proposal.messageId !== update.messageId)) {
      return { reply: expiredReply };
    }
    if (!proposal) return { reply: "当前没有可确认的提案。" };
    if (action === "cancel") return { ...this.cancel(chat), announce: true };
    return executeConfirmedTool({
      store: this.store, sql: this.sql, update, chat, proposal, confirmedReply,
    });
  }

  cancel(chat) {
    this.sql.exec("UPDATE chat_state SET proposal = NULL, revision = revision + 1 WHERE chat_id = ?", chat.chat_id);
    return { reply: cancelledReply, removeMessageId: chat.proposal?.messageId };
  }

  status(chat) {
    const counts = this.sql.exec(
      "SELECT dispatch_state, model_id, COUNT(*) AS count FROM tasks WHERE chat_id = ? AND " +
      "(dispatch_state IN ('queued', 'checking', 'unknown') OR (dispatch_state = 'dispatched' AND " +
      "(SELECT conclusion FROM runs WHERE runs.task_id = tasks.task_id ORDER BY attempt DESC LIMIT 1) IS NULL)) " +
      "AND NOT EXISTS (SELECT 1 FROM site_reviews WHERE site_reviews.task_id = tasks.task_id) " +
      "GROUP BY dispatch_state, model_id", chat.chat_id,
    ).toArray();
    const labels = {
      queued: "已入队",
      checking: "正在核对派发",
      dispatched: "已派发，等待回执",
      unknown: "派发待核实",
    };
    const proposal = this.currentProposal(chat);
    const review = this.store.first(
      "SELECT site_reviews.summary, site_reviews.scope, site_reviews.preview_branch, site_reviews.preview_round, tasks.model_id " +
      "FROM site_reviews JOIN tasks USING(task_id) " +
      "WHERE site_reviews.chat_id = ? AND site_reviews.state IN ('pending', 'dispatching', 'checking', 'publishing') " +
      "ORDER BY site_reviews.created_at DESC LIMIT 1", chat.chat_id,
    );
    return [
      "当前聊天模型：" + chatModelLabel(this.store.env, this.selectedModel(chat.chat_id)),
      proposal ? "待确认提案：" + proposal.summary + "（模型：" +
        (normalizeChatModel(proposal.modelId) ? chatModelLabel(this.store.env, proposal.modelId) : "模型未绑定") + "）"
        : "当前没有待确认提案。",
      review ? (review.scope === "project_add_modify_v1" && review.preview_branch
        ? "待合并项目预览：" + review.summary + "（分支：" + review.preview_branch + " · 第 " + (review.preview_round ?? 1) + " 轮 · 模型：" +
          (normalizeChatModel(review.model_id) ? chatModelLabel(this.store.env, review.model_id) : "模型未绑定") + "）"
        : "待审核补丁：" + review.summary + "（模型：" +
          (normalizeChatModel(review.model_id) ? chatModelLabel(this.store.env, review.model_id) : "模型未绑定") + "）")
        : "当前没有待审核补丁。",
      ...(counts.length ? counts.map(({ dispatch_state, model_id, count }) => labels[dispatch_state] +
        "（" + (normalizeChatModel(model_id) ? chatModelLabel(this.store.env, model_id) : "模型未绑定") + "）：" + count + " 项")
        : [review ? "除待审核补丁外，当前没有其它正在执行的任务。" : "当前没有正在执行的任务。"]),
      this.store.images.status(chat.chat_id),
      this.store.localChat.status(),
      "待执行提醒：" + this.store.first(
        "SELECT COUNT(*) AS count FROM reminders WHERE chat_id=? AND state IN ('scheduled','sending')", chat.chat_id,
      ).count,
      "定时自动化：" + this.store.first(
        "SELECT COUNT(*) AS count FROM automations WHERE chat_id=? AND state='active'", chat.chat_id,
      ).count + " 项运行中（/automations 管理）",
    ].join("\n");
  }

  usage(chatId) {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const offsetMs = 8 * 60 * 60 * 1000;
    const todayStart = Math.floor((now + offsetMs) / dayMs) * dayMs - offsetMs;
    const rows = this.sql.exec(
      "SELECT model_id, source, COUNT(*) AS calls, " +
      "SUM(CASE WHEN recorded_at >= ? THEN 1 ELSE 0 END) AS today_calls, " +
      "SUM(prompt_tokens) AS input_tokens, SUM(completion_tokens) AS output_tokens, " +
      "SUM(cache_hit_tokens) AS cache_hit_tokens, SUM(cache_miss_tokens) AS cache_miss_tokens, " +
      "SUM(CASE WHEN prompt_tokens IS NULL OR completion_tokens IS NULL THEN 1 ELSE 0 END) AS unknown_calls, " +
      "SUM(CASE WHEN recorded_at >= ? THEN prompt_tokens ELSE 0 END) AS today_input, " +
      "SUM(CASE WHEN recorded_at >= ? THEN completion_tokens ELSE 0 END) AS today_output " +
      "FROM model_usage WHERE chat_id = ? AND recorded_at >= ? GROUP BY model_id, source ORDER BY model_id, source",
      todayStart, todayStart, todayStart, chatId, now - 30 * dayMs,
    ).toArray();
    if (!rows.length) return "最近 30 天还没有可查询的模型调用记录。";
    const lines = rows.map((row) => {
      const name = (row.model_id ?? "未知模型") + (row.source === "evolve" ? "（网站任务）" : "（聊天）");
      const input = row.input_tokens ?? 0;
      const output = row.output_tokens ?? 0;
      const todayInput = row.today_input ?? 0;
      const todayOutput = row.today_output ?? 0;
      const cacheHit = row.cache_hit_tokens ?? 0;
      const cacheMiss = row.cache_miss_tokens ?? 0;
      return name + "：今日 " + row.today_calls + " 次，输入 " + todayInput + " / 输出 " + todayOutput +
        " tokens；近 30 天 " + row.calls + " 次，输入 " + input + " / 输出 " + output +
        " tokens（缓存命中 " + cacheHit + "，未命中 " + cacheMiss +
        (row.unknown_calls ? "，" + row.unknown_calls + " 次用量未知" : "") + "）";
    });
    return ["模型用量（按服务商返回值统计，不等于费用）", ...lines].join("\n");
  }

  async process() {
    const job = this.head();
    if (!job || job.due_at > Date.now()) return;
    if (job.state === "ready" || job.state === "ready_retry") {
      await this.sendReply(job);
    } else if (job.state === "processing") {
      // A previous invocation stopped before recording the result. Finish without another model call.
      console.warn({ event: "model_reply_failed", update_id: job.update_id, issue: "interrupted" });
      this.store.storage.transactionSync(() => this.recordReply(job, null,
        job.model_id === "local" ? "上次本地聊天提交被中断，没有自动重试或切换收费模型，请重新发送。"
          : job.image ? "上次图片识别被中断，未自动重试。请重新发送图片。" : undefined));
    } else {
      await this.generateReply(job);
    }
  }

  async generateReply(job) {
    this.sql.exec(
      "UPDATE telegram_updates SET state = 'processing', due_at = ? WHERE update_id = ?",
      Date.now() + chatModelConfig(this.store.env, job.model_id ?? defaultChatModel).timeoutMs +
        (job.image ? imageDownloadBudgetMs : 0) + 5000, job.update_id,
    );
    await this.store.schedule();
    const chat = this.chat(job.chat_id);
    if (chat.epoch !== job.epoch) return;
    if (chat.revision !== job.revision) {
      const history = [...chat.history, { user: historyInput(job), assistant: null }].slice(-12);
      const lengthOf = (turn) => turn.user.length + (turn.assistant ?? "").length;
      let length = history.reduce((sum, turn) => sum + lengthOf(turn), 0);
      while (history.length > 1 && length > 16_000) length -= lengthOf(history.shift());
      this.sql.exec(
        "UPDATE chat_state SET history = ? WHERE chat_id = ? AND epoch = ? AND revision = ?",
        JSON.stringify(history), job.chat_id, job.epoch, chat.revision,
      );
      this.sql.exec(
        "UPDATE telegram_updates SET state = 'stale', due_at = NULL, user_text = NULL, image = NULL, reply = NULL, proposal_id = NULL " +
        "WHERE update_id = ? AND state = 'processing'", job.update_id,
      );
      return;
    }

    if (job.model_id === "local") {
      const failure = this.store.localChat.enqueue(job, chat.history);
      if (failure) this.store.storage.transactionSync(() => this.recordReply(job, null, failure));
      return;
    }
    let output = null;
    let failureReply;
    try {
      const queueWaitMs = Math.max(0, Date.now() - job.received_at);
      const modelId = job.model_id ?? defaultChatModel;
      let image = null;
      if (job.image) {
        const config = chatModelConfig(this.store.env, modelId);
        if (!config.apiKey?.trim()) {
          throw new ModelReplyError("missing_api_key", "对话服务尚未配置 " + config.secretName + "。");
        }
        if (!config.imageInput) {
          throw new ModelReplyError("image_not_supported",
            "当前选择的模型尚未接入识图，请用 /model 选择 sol、sol62、fangzhou、fangzhou62、fangzhou63、astra 或 astra63 后重新发送图片。");
        }
        const reference = JSON.parse(job.image);
        image = { ...await loadTelegramImage(this.store.env, reference), imageOnly: reference.imageOnly === true };
        // A clear, model switch or newer message during download must prevent a billed call.
        const current = this.chat(job.chat_id);
        if (current.epoch !== job.epoch || current.revision !== job.revision) {
          this.store.storage.transactionSync(() => this.recordReply(job, null));
          return;
        }
      }
      const runtimeContext = buildModelContext(this.store, job.chat_id, modelId);
      output = await draftReply(this.store.env, job.user_text, chat.history, chat.proposal, job.update_id,
        modelId, queueWaitMs, (event) => this.store.recordModelUsage(job.chat_id, event), runtimeContext, image);
    } catch (error) {
      let issue = "request_failed";
      if (error instanceof ModelReplyError || error instanceof MediaError) {
        issue = error.code;
        failureReply = error.userMessage;
      } else if (error?.name === "TimeoutError") {
        issue = "timeout";
        failureReply = job.image ? "这次图片识别超时，请稍后重新发送图片。" : "这次模型响应超时，请稍后再试。";
      }
      if (job.image && !failureReply) failureReply = "图片识别失败，请稍后重新发送图片，或使用 /model 切换模型。";
      console.warn({ event: "model_reply_failed", update_id: job.update_id, issue,
        ...(error instanceof ModelReplyError && error.diagnostics ? error.diagnostics : {}) });
    }
    this.store.storage.transactionSync(() => this.recordReply(job, output, failureReply));
  }

  recordReply(job, output, failureReply) {
    const current = this.store.first("SELECT state FROM telegram_updates WHERE update_id = ?", job.update_id);
    if (current?.state !== "processing") return;
    const chat = this.chat(job.chat_id);
    if (chat.epoch !== job.epoch) {
      this.sql.exec(
        "UPDATE telegram_updates SET state = 'stale', due_at = NULL, user_text = NULL, image = NULL, reply = NULL, proposal_id = NULL " +
        "WHERE update_id = ? AND state = 'processing'", job.update_id,
      );
      return;
    }
    if (chat.revision !== job.revision) {
      const history = [...chat.history, { user: historyInput(job), assistant: null }].slice(-12);
      const lengthOf = (turn) => turn.user.length + (turn.assistant ?? "").length;
      let length = history.reduce((sum, turn) => sum + lengthOf(turn), 0);
      while (history.length > 1 && length > 16_000) length -= lengthOf(history.shift());
      this.sql.exec(
        "UPDATE chat_state SET history = ? WHERE chat_id = ? AND epoch = ? AND revision = ?",
        JSON.stringify(history), job.chat_id, job.epoch, chat.revision,
      );
      this.sql.exec(
        "UPDATE telegram_updates SET state = 'stale', due_at = NULL, user_text = NULL, image = NULL, reply = NULL, proposal_id = NULL " +
        "WHERE update_id = ? AND state = 'processing'", job.update_id,
      );
      return;
    }

    let proposal = null;
    if (output) {
      const history = [...chat.history, { user: historyInput(job), assistant: output.reply }].slice(-12);
      const lengthOf = (turn) => turn.user.length + (turn.assistant ?? "").length;
      let length = history.reduce((sum, turn) => sum + lengthOf(turn), 0);
      while (history.length > 1 && length > 16_000) {
        length -= lengthOf(history.shift());
      }
      if (output.proposal) {
        const rawUserText = !job.image && typeof job.user_text === "string" ? job.user_text.trim() : "";
        let nextProposal = output.proposal;
        if (nextProposal.toolId === "project_edit") {
          const drafted = nextProposal.input?.prompt ?? "";
          if (!chat.proposal && rawUserText.length >= 160 && rawUserText.length <= 8192) {
            if (rawUserText.length > 3000) {
              nextProposal = { ...nextProposal, fullPrompt: drafted.includes(rawUserText.slice(0, 120)) ? rawUserText
                : (drafted + "\n\n【用户原始完整规范（须严格逐条满足）】\n" + rawUserText).slice(0, 12_000) };
            } else if (drafted.length < rawUserText.length * 0.65 && !drafted.includes(rawUserText)) {
              const combined = drafted + "\n\n【用户原始完整规范（须严格逐条满足）】\n" + rawUserText;
              nextProposal = combined.length <= 3000
                ? { ...nextProposal, input: { ...nextProposal.input, prompt: combined } }
                : { ...nextProposal, fullPrompt: combined.slice(0, 12_000) };
            }
          } else if (chat.proposal?.toolId === "project_edit" && typeof chat.proposal.fullPrompt === "string" &&
                     drafted === chat.proposal.input?.prompt) {
            nextProposal = { ...nextProposal, fullPrompt: chat.proposal.fullPrompt };
          }
          const activePreview = this.store.activeProjectPreview(job.chat_id);
          if (activePreview?.preview_branch) {
            nextProposal = {
              ...nextProposal,
              previewBranch: activePreview.preview_branch,
              previewRound: (activePreview.preview_round ?? 1) + 1,
            };
          }
        }
        proposal = {
          ...nextProposal,
          modelId: normalizeChatModel(job.model_id) ?? defaultChatModel,
          id: crypto.randomUUID(), revision: chat.revision, messageId: null,
        };
      }
      this.sql.exec(
        "UPDATE chat_state SET history = ?, proposal = ? WHERE chat_id = ? AND revision = ?",
        JSON.stringify(history), proposal && JSON.stringify(proposal), job.chat_id, job.revision,
      );
    } else {
      this.sql.exec("UPDATE chat_state SET proposal = NULL WHERE chat_id = ?", job.chat_id);
    }

    this.sql.exec(
      "UPDATE telegram_updates SET state = 'ready', due_at = ?, user_text = NULL, image = NULL, reply = ?, proposal_id = ? " +
      "WHERE update_id = ?",
      Date.now(), output?.reply ?? failureReply ?? (chatModelConfig(this.store.env, job.model_id ?? defaultChatModel).apiKey
        ? fallbackReply : "对话服务尚未配置 " + chatModelConfig(this.store.env, job.model_id ?? defaultChatModel).secretName + "。"),
      proposal?.id ?? null, job.update_id,
    );
  }

  async sendReply(job) {
    const chat = this.chat(job.chat_id);
    if (chat.epoch !== job.epoch) return;
    const claimed = this.store.first(
      "UPDATE telegram_updates SET state = 'done', due_at = NULL, reply = NULL, proposal_id = NULL " +
      "WHERE update_id = ? AND state = ? RETURNING update_id", job.update_id, job.state,
    );
    if (!claimed || chat.epoch !== job.epoch) return;

    const proposal = chat.proposal?.id === job.proposal_id && chat.revision === job.revision ? chat.proposal : null;
    // Preserve the entire confirmed instruction and scope. Only shorten the
    // conversational preface when a large project draft approaches Telegram's limit.
    let proposalBody = proposal ? "\n\n提案：" + proposal.summary + "\n\n" + proposalText(proposal) : "";
    if (proposalBody.length > 4096) {
      const marker = "\n…（预览已折叠，完整指令已保存）…\n";
      const tailKeep = 260;
      const headKeep = Math.max(0, 4096 - marker.length - tailKeep);
      const head = proposalBody.slice(0, headKeep).replace(/[\uD800-\uDBFF]$/, "");
      const tail = proposalBody.slice(-tailKeep).replace(/^[\uDC00-\uDFFF]/, "");
      proposalBody = head + marker + tail;
    }
    const replyBudget = Math.max(0, 4096 - proposalBody.length);
    const visibleReply = job.reply.length > replyBudget
      ? job.reply.slice(0, Math.max(0, replyBudget - 1)).replace(/[\uD800-\uDBFF]$/, "") + (replyBudget ? "…" : "")
      : job.reply;
    const text = visibleReply + proposalBody;
    const delivery = await sendTelegram(this.store.env, job.chat_id, text, proposal?.id, proposal?.toolId);
    if (delivery.status === 429 && job.state === "ready" && delivery.retryAfterMs <= 60_000 &&
        this.chat(job.chat_id).epoch === job.epoch) {
      this.sql.exec(
        "UPDATE telegram_updates SET state = 'ready_retry', due_at = ?, reply = ?, proposal_id = ? WHERE update_id = ?",
        Date.now() + delivery.retryAfterMs, job.reply, job.proposal_id, job.update_id,
      );
      return;
    }
    const sent = delivery.result;
    if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) {
      console.warn({ event: "telegram_reply_delivery_failed", update_id: job.update_id, http_status: delivery.status });
      if (proposal) {
        this.sql.exec(
          "UPDATE chat_state SET proposal = NULL WHERE chat_id = ? AND epoch = ? AND revision = ?",
          job.chat_id, job.epoch, job.revision,
        );
      }
      return;
    }
    if (!proposal) return;

    const current = this.store.first(
      "UPDATE chat_state SET proposal = ? WHERE chat_id = ? AND epoch = ? AND revision = ? RETURNING chat_id",
      JSON.stringify({ ...proposal, messageId: sent.message_id }), job.chat_id, job.epoch, job.revision,
    );
    if (!current) await removeTelegramButtons(this.store.env, job.chat_id, sent.message_id);
  }
}
