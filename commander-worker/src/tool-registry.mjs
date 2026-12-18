import { normalizeChatModel } from "./chat-models.mjs";

const reminderLimitMs = 30 * 24 * 60 * 60 * 1000;
const reminderMinimumLeadMs = 60 * 1000;
const reminderTimePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/i;
const own = (value, keys) => Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const text = (value, limit) => typeof value === "string" && value.trim().length > 0 && value.trim().length <= limit
  ? value.trim() : null;

function siteEdit(value, now) {
  let proposal = value;
  // Keep already stored website proposals usable after the registry rollout.
  if (Object.hasOwn(value, "prompt") && Object.hasOwn(value, "summary") && Object.keys(value).length >= 2) {
    proposal = { tool: "site_edit", summary: value.summary, input: { prompt: value.prompt } };
  }
  if (!own(proposal, ["tool", "summary", "input"]) || proposal.tool !== "site_edit" ||
      !proposal.input || !own(proposal.input, ["prompt"])) return null;
  const summary = text(proposal.summary, 160);
  const prompt = text(proposal.input.prompt, 1800);
  if (!summary || !prompt) return null;
  return { toolId: "site_edit", toolVersion: 1, summary, input: { prompt }, createdAt: now };
}

function reminderCreate(value, now) {
  if (!own(value, ["tool", "summary", "input"]) || value.tool !== "reminder_create" ||
      !value.input || !own(value.input, ["due_at", "message"])) return null;
  const summary = text(value.summary, 160);
  const message = text(value.input.message, 500);
  const dateMatch = typeof value.input.due_at === "string" ? reminderTimePattern.exec(value.input.due_at) : null;
  let dueAt = NaN;
  if (dateMatch) {
    const [, year, month, day, hour, minute, second = "0"] = dateMatch;
    const localDate = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
    const calendarValid = localDate.getUTCFullYear() === +year && localDate.getUTCMonth() === +month - 1 &&
      localDate.getUTCDate() === +day && localDate.getUTCHours() === +hour &&
      localDate.getUTCMinutes() === +minute && localDate.getUTCSeconds() === +second;
    if (calendarValid) dueAt = Date.parse(value.input.due_at);
  }
  if (!summary || !message || !Number.isSafeInteger(dueAt) ||
      dueAt < now + reminderMinimumLeadMs || dueAt > now + reminderLimitMs) return null;
  return { toolId: "reminder_create", toolVersion: 1, summary, input: { dueAt, message }, createdAt: now };
}

function consumeProposal(sql, chatId) {
  sql.exec("UPDATE chat_state SET proposal = NULL, revision = revision + 1 WHERE chat_id = ?", chatId);
}

const registry = new Map([
  ["site_edit", Object.freeze({
    id: "site_edit",
    version: 1,
    confirmationLabel: "✅ 确认推送修改",
    validate: siteEdit,
    describe(proposal) {
      return proposal.input.prompt;
    },
    execute({ store, sql, update, proposal, chat, confirmedReply }) {
      const { GITHUB_DISPATCH_TOKEN, GITHUB_OWNER, GITHUB_REPO } = store.env;
      if (!GITHUB_DISPATCH_TOKEN || !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(GITHUB_OWNER ?? "") ||
          !/^[A-Za-z0-9_.-]+$/.test(GITHUB_REPO ?? "")) {
        return { reply: "网站修改暂时无法派发，GitHub 配置待检查。提案已保留。" };
      }
      const modelId = normalizeChatModel(proposal.modelId);
      if (!modelId) {
        sql.exec("UPDATE chat_state SET proposal = NULL WHERE chat_id = ?", update.chatId);
        return { reply: "这个旧提案没有记录模型。请重新发送需求生成新提案，再确认执行。",
          removeMessageId: proposal.messageId };
      }
      if (!store.enqueueTask(update.updateId, update.chatId, proposal.input.prompt, modelId)) return {};
      consumeProposal(sql, update.chatId);
      return { reply: confirmedReply, removeMessageId: proposal.messageId, announce: update.kind === "callback" };
    },
  })],
  ["reminder_create", Object.freeze({
    id: "reminder_create",
    version: 1,
    confirmationLabel: "✅ 确认设置提醒",
    validate: reminderCreate,
    describe(proposal) {
      const due = new Date(proposal.input.dueAt).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai", hour12: false,
      });
      return "提醒时间（北京时间）：" + due + "\n提醒内容：" + proposal.input.message;
    },
    execute({ store, sql, update, proposal }) {
      const created = store.createReminder(update.updateId, update.chatId, proposal);
      if (!created) return { reply: "提醒未能设置，请检查提醒时间或待执行提醒数量后重试。提案仍然有效。" };
      consumeProposal(sql, update.chatId);
      return {
        reply: "提醒已设置，将在 " + created.dueLabel + "（北京时间）通知你。",
        removeMessageId: proposal.messageId,
        announce: update.kind === "callback",
      };
    },
  })],
]);

export function normalizeToolProposal(value, now = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.tool === "site_edit" || Object.hasOwn(value, "prompt")) return siteEdit(value, now);
  if (value.tool === "reminder_create") return reminderCreate(value, now);
  return null;
}

export function getTool(toolId) {
  return registry.get(toolId) ?? null;
}

export function proposalText(proposal) {
  return (getTool(proposal?.toolId)?.describe(proposal) ?? "此提案无法显示，请重新生成。");
}

export function proposalConfirmationLabel(proposal) {
  return getTool(proposal?.toolId)?.confirmationLabel ?? "✅ 确认";
}

export function executeConfirmedTool(context) {
  const tool = getTool(context.proposal?.toolId);
  if (!tool || context.proposal.toolVersion !== tool.version) {
    context.sql.exec("UPDATE chat_state SET proposal = NULL WHERE chat_id = ?", context.update.chatId);
    return { reply: "这个工具提案已失效，请重新发送需求。", removeMessageId: context.proposal?.messageId };
  }
  return tool.execute(context);
}
