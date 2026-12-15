import { draftReply, ModelReplyError, modelTimeoutMs } from "./llm.mjs";
import { removeTelegramButtons, sendTelegram } from "./telegram.mjs";

const updateRetentionMs = 7 * 24 * 60 * 60 * 1000;
const fallbackReply = "暂时无法生成回复，请稍后再试。";
const expiredReply = "这份提案已失效，请以最新的提案为准。";
const confirmedReply = "已开始执行，完成后会发回执。";
const cancelledReply = "已取消待确认修改。";
const helpReply = [
  "我是 Midnight Arcade 助手。可以聊游戏点子、回答问题，或者帮你起草网站修改。",
  "想改网站时，直接描述需求，例如「把赛车游戏改成暗黑风，保留触屏操作」。收到提案后，点「确认推送修改」才会开始执行，也可以点「取消」。",
  "本地生图：/draw 中文画面描述，例如 /draw 雨窗边的一只橘猫。电脑、ComfyUI 和生图桥接程序需要保持运行；图片完成后会发回这里。此命令直接生图，不调用聊天模型或修改网站。",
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
  }

  head() {
    return this.store.first(
      "SELECT * FROM telegram_updates WHERE due_at IS NOT NULL ORDER BY received_at, update_id LIMIT 1",
    );
  }

  chat(chatId) {
    const row = this.store.first("SELECT * FROM chat_state WHERE chat_id = ?", chatId);
    return { ...row, history: JSON.parse(row.history), proposal: JSON.parse(row.proposal) };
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
      return this.confirmOrCancel(update, chat, update.action);
    }
    const draw = /^\/draw(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(update.text);
    if (draw) return this.store.images.enqueue(update, (draw[1] ?? "").trim());

    switch (update.text) {
      case "/push":
        return this.confirmOrCancel(update, chat, "confirm");
      case "/cancel":
        return this.cancel(chat);
      case "/reset":
      case "/clear":
        this.sql.exec(
          "UPDATE chat_state SET history = '[]', proposal = NULL, epoch = epoch + 1, revision = revision + 1 " +
          "WHERE chat_id = ?", chatId,
        );
        this.sql.exec(
          "UPDATE telegram_updates SET state = 'done', due_at = NULL, user_text = NULL, reply = NULL, proposal_id = NULL " +
          "WHERE chat_id = ? AND due_at IS NOT NULL", chatId,
        );
        return { reply: "已清空对话历史和待确认提案。", removeMessageId: chat.proposal?.messageId };
      case "/status":
        return { reply: this.status(chat) };
      case "/help":
        return { reply: helpReply };
      default: {
        const revision = chat.revision + 1;
        this.sql.exec("UPDATE chat_state SET revision = ? WHERE chat_id = ?", revision, chatId);
        this.sql.exec(
          "UPDATE telegram_updates SET state = 'queued', due_at = ?, epoch = ?, revision = ?, user_text = ? " +
          "WHERE update_id = ?", now, chat.epoch, revision, update.text, updateId,
        );
        return { removeMessageId: this.currentProposal(chat)?.messageId };
      }
    }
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
    const { GITHUB_DISPATCH_TOKEN, GITHUB_OWNER, GITHUB_REPO } = this.store.env;
    if (!GITHUB_DISPATCH_TOKEN || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(GITHUB_OWNER ?? "") ||
        !/^[A-Za-z0-9_.-]+$/.test(GITHUB_REPO ?? "")) {
      return { reply: "网站修改暂时无法派发，GitHub 配置待检查。提案已保留。" };
    }

    // The caller already holds the transaction that deduplicates the update and consumes the proposal.
    if (!this.store.enqueueTask(update.updateId, update.chatId, proposal.prompt)) return {};
    this.sql.exec(
      "UPDATE chat_state SET proposal = NULL, revision = revision + 1 WHERE chat_id = ?", update.chatId,
    );
    return { reply: confirmedReply, removeMessageId: proposal.messageId, announce: isButton };
  }

  cancel(chat) {
    this.sql.exec("UPDATE chat_state SET proposal = NULL, revision = revision + 1 WHERE chat_id = ?", chat.chat_id);
    return { reply: cancelledReply, removeMessageId: chat.proposal?.messageId };
  }

  status(chat) {
    const counts = this.sql.exec(
      "SELECT dispatch_state, COUNT(*) AS count FROM tasks WHERE chat_id = ? AND " +
      "(dispatch_state IN ('queued', 'checking', 'unknown') OR (dispatch_state = 'dispatched' AND " +
      "(SELECT conclusion FROM runs WHERE runs.task_id = tasks.task_id ORDER BY attempt DESC LIMIT 1) IS NULL)) " +
      "GROUP BY dispatch_state", chat.chat_id,
    ).toArray();
    const labels = {
      queued: "已入队",
      checking: "正在核对派发",
      dispatched: "已派发，等待回执",
      unknown: "派发待核实",
    };
    const proposal = this.currentProposal(chat);
    return [
      proposal ? "待确认提案：" + proposal.summary : "当前没有待确认提案。",
      ...(counts.length ? counts.map(({ dispatch_state, count }) => labels[dispatch_state] + "：" + count + " 项")
        : ["当前没有正在执行的任务。"]),
      this.store.images.status(chat.chat_id),
    ].join("\n");
  }

  async process() {
    const job = this.head();
    if (!job || job.due_at > Date.now()) return;
    if (job.state === "ready" || job.state === "ready_retry") {
      await this.sendReply(job);
    } else if (job.state === "processing") {
      // A previous invocation stopped before recording the result. Finish without another model call.
      console.warn({ event: "model_reply_failed", update_id: job.update_id, issue: "interrupted" });
      this.store.storage.transactionSync(() => this.recordReply(job, null));
    } else {
      await this.generateReply(job);
    }
  }

  async generateReply(job) {
    this.sql.exec(
      "UPDATE telegram_updates SET state = 'processing', due_at = ? WHERE update_id = ?",
      Date.now() + modelTimeoutMs + 5000, job.update_id,
    );
    await this.store.schedule();
    const chat = this.chat(job.chat_id);
    if (chat.epoch !== job.epoch) return;

    let output = null;
    let failureReply;
    try {
      output = await draftReply(this.store.env, job.user_text, chat.history, chat.proposal, job.update_id);
    } catch (error) {
      let issue = "request_failed";
      if (error instanceof ModelReplyError) {
        issue = error.code;
        failureReply = error.userMessage;
      } else if (error?.name === "TimeoutError") {
        issue = "timeout";
        failureReply = "这次模型响应超时，请稍后再试。";
      }
      console.warn({ event: "model_reply_failed", update_id: job.update_id, issue });
    }
    this.store.storage.transactionSync(() => this.recordReply(job, output, failureReply));
  }

  recordReply(job, output, failureReply) {
    const current = this.store.first("SELECT state FROM telegram_updates WHERE update_id = ?", job.update_id);
    if (current?.state !== "processing") return;
    const chat = this.chat(job.chat_id);
    if (chat.epoch !== job.epoch) return;

    let proposal = null;
    if (output) {
      const history = [...chat.history, { user: job.user_text, assistant: output.reply }].slice(-12);
      let length = history.reduce((sum, turn) => sum + turn.user.length + turn.assistant.length, 0);
      while (history.length > 1 && length > 16_000) {
        const removed = history.shift();
        length -= removed.user.length + removed.assistant.length;
      }
      if (job.revision === chat.revision && output.proposal) {
        proposal = { ...output.proposal, id: crypto.randomUUID(), revision: chat.revision, messageId: null };
      }
      this.sql.exec(
        "UPDATE chat_state SET history = ?, proposal = CASE WHEN revision = ? THEN ? ELSE proposal END " +
        "WHERE chat_id = ?",
        JSON.stringify(history), job.revision, proposal && JSON.stringify(proposal), job.chat_id,
      );
    } else if (job.revision === chat.revision) {
      this.sql.exec("UPDATE chat_state SET proposal = NULL WHERE chat_id = ?", job.chat_id);
    }

    this.sql.exec(
      "UPDATE telegram_updates SET state = 'ready', due_at = ?, user_text = NULL, reply = ?, proposal_id = ? " +
      "WHERE update_id = ?",
      Date.now(), output?.reply ?? failureReply ?? (this.store.env.DEEPSEEK_API_KEY
        ? fallbackReply : "对话服务尚未配置 DEEPSEEK_API_KEY。"),
      proposal?.id ?? null, job.update_id,
    );
  }

  async sendReply(job) {
    const chat = this.chat(job.chat_id);
    const claimed = this.store.first(
      "UPDATE telegram_updates SET state = 'done', due_at = NULL, reply = NULL, proposal_id = NULL " +
      "WHERE update_id = ? AND state = ? RETURNING update_id", job.update_id, job.state,
    );
    if (!claimed || chat.epoch !== job.epoch) return;

    const proposal = chat.proposal?.id === job.proposal_id && chat.revision === job.revision ? chat.proposal : null;
    const text = proposal ? job.reply + "\n\n修改提案：" + proposal.summary + "\n\n实际指令：\n" + proposal.prompt : job.reply;
    const delivery = await sendTelegram(this.store.env, job.chat_id, text, proposal?.id);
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
