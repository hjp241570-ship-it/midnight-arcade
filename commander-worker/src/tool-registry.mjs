import { normalizeChatModel } from "./chat-models.mjs";
import { normalizeAutomationConfig } from "./automation-registry.mjs";

const reminderLimitMs = 30 * 24 * 60 * 60 * 1000;
const reminderMinimumLeadMs = 60 * 1000;
const reminderTimePattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/i;
const automationMinimumLeadMs = 5 * 60 * 1000;
const automationFirstRunLimitMs = 30 * 24 * 60 * 60 * 1000;
export const toolLimits = Object.freeze({
  automationActivePerChat: 5,
  reminderActivePerChat: 20,
  automationMaxRuns: 30,
  automationBatchMinItems: 2,
  automationBatchMaxItems: 5,
  projectPromptCharacters: 3000,
  reminderMinimumLeadMs,
  reminderLimitMs,
  automationMinimumLeadMs,
  automationFirstRunLimitMs,
});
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

function projectEdit(value, now) {
  if (!own(value, ["tool", "summary", "input"]) || value.tool !== "project_edit" ||
      !value.input || !own(value.input, ["prompt"])) return null;
  const summary = text(value.summary, 160);
  const config = normalizeAutomationConfig("project_edit", { prompt: value.input.prompt });
  if (!summary || !config) return null;
  return { toolId: "project_edit", toolVersion: 1, summary, input: config, createdAt: now };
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

function parseShanghaiTime(value) {
  const match = typeof value === "string" ? reminderTimePattern.exec(value) : null;
  if (!match || !value.endsWith("+08:00")) return NaN;
  const [, year, month, day, hour, minute, second = "0"] = match;
  const localDate = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  const calendarValid = localDate.getUTCFullYear() === +year && localDate.getUTCMonth() === +month - 1 &&
    localDate.getUTCDate() === +day && localDate.getUTCHours() === +hour &&
    localDate.getUTCMinutes() === +minute && localDate.getUTCSeconds() === +second;
  return calendarValid ? Date.parse(value) : NaN;
}

function automationSchedule(input, now) {
  const firstAt = parseShanghaiTime(input.first_at);
  const frequency = input.frequency;
  const maxRuns = input.max_runs;
  let weekdays = [];
  if (frequency === "weekly" && Array.isArray(input.weekdays) && input.weekdays.length >= 1 &&
      input.weekdays.length <= 7 && input.weekdays.every((day) => Number.isInteger(day) && day >= 1 && day <= 7)) {
    weekdays = [...new Set(input.weekdays)].sort((a, b) => a - b);
    const firstWeekday = new Date(firstAt + 8 * 60 * 60 * 1000).getUTCDay() || 7;
    if (!weekdays.includes(firstWeekday)) return null;
  } else if ((frequency === "once" || frequency === "daily") &&
      Array.isArray(input.weekdays) && input.weekdays.length === 0) {
    // Non-weekly schedules have no weekday selector.
  } else {
    return null;
  }
  if (!Number.isSafeInteger(firstAt) || firstAt < now + automationMinimumLeadMs ||
      firstAt > now + automationFirstRunLimitMs || !["once", "daily", "weekly"].includes(frequency) ||
      !Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > toolLimits.automationMaxRuns ||
      (frequency === "once" && maxRuns !== 1) || (frequency !== "once" && maxRuns < 2)) return null;
  return { firstAt, frequency, weekdays, maxRuns };
}

function siteAutomation(value, now) {
  if (!own(value, ["tool", "summary", "input"]) || value.tool !== "site_automation" ||
      !value.input || !own(value.input, ["prompt", "first_at", "frequency", "weekdays", "max_runs"])) return null;
  const summary = text(value.summary, 160);
  const config = normalizeAutomationConfig("site_edit", { prompt: value.input.prompt });
  const schedule = automationSchedule(value.input, now);
  if (!summary || !config || !schedule) return null;
  return {
    toolId: "site_automation", toolVersion: 1, summary,
    input: { ...config, ...schedule }, createdAt: now,
  };
}

function projectAutomation(value, now) {
  if (!own(value, ["tool", "summary", "input"]) || value.tool !== "project_automation" ||
      !value.input || !own(value.input, ["prompt", "first_at", "frequency", "weekdays", "max_runs"])) return null;
  const summary = text(value.summary, 160);
  const config = normalizeAutomationConfig("project_edit", { prompt: value.input.prompt });
  const schedule = automationSchedule(value.input, now);
  if (!summary || !config || !schedule) return null;
  return {
    toolId: "project_automation", toolVersion: 1, summary,
    input: { ...config, ...schedule }, createdAt: now,
  };
}

function urlMonitorAutomation(value, now) {
  if (!own(value, ["tool", "summary", "input"]) || value.tool !== "url_monitor_automation" ||
      !value.input || !own(value.input, ["urls", "first_at", "frequency", "weekdays", "max_runs"])) return null;
  const summary = text(value.summary, 160);
  const config = normalizeAutomationConfig("url_health_check", { urls: value.input.urls });
  const schedule = automationSchedule(value.input, now);
  if (!summary || !config || !schedule) return null;
  return {
    toolId: "url_monitor_automation", toolVersion: 1, summary,
    input: { ...config, ...schedule }, createdAt: now,
  };
}

function automationPlanDescription(proposal, index) {
  const input = proposal.input;
  const first = new Date(input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const frequency = input.frequency === "once" ? "单次"
    : input.frequency === "daily" ? "每天" : "每周 " + input.weekdays.join("、");
  const toolName = proposal.toolId === "site_automation" ? "网站修改"
    : proposal.toolId === "project_automation" ? "完整项目修改" : "只读网址巡检";
  const details = ["site_automation", "project_automation"].includes(proposal.toolId)
    ? "指令：\n" + input.prompt
    : "网址：\n" + input.urls.map((url) => "• " + url).join("\n");
  return (index + 1) + ". " + proposal.summary + "（" + toolName + "）\n" +
    "首次运行：" + first + "（北京时间）；频率：" + frequency + "；最多 " + input.maxRuns + " 次\n" + details;
}

function automationBatchDescription(items) {
  return "确认后会一次保存并授权以下 " + items.length + " 项自动任务：\n\n" +
    items.map(automationPlanDescription).join("\n\n") +
    "\n\n各项会独立执行、回报和管理。完整项目任务可新增或修改源码、测试、文档与普通配置（含 Worker 与 Wrangler）；禁止删除文件、访问密钥/环境文件/凭据及生成物，.github/ 与根 AGENTS.md 保持只读。旧网站任务保留原有静态站点限制。网址巡检仅发送 HTTPS HEAD，不读取正文、不跟随重定向、不调用模型。可随时用 /automations 管理。";
}

function automationBatch(value, now) {
  if (!own(value, ["tool", "summary", "items"]) || value.tool !== "automation_batch" ||
      !Array.isArray(value.items) || value.items.length < toolLimits.automationBatchMinItems ||
      value.items.length > toolLimits.automationBatchMaxItems) return null;
  const summary = text(value.summary, 160);
  if (!summary) return null;
  const items = [];
  const signatures = new Set();
  for (const item of value.items) {
    if (!item || !["site_automation", "project_automation", "url_monitor_automation"].includes(item.tool)) return null;
    const normalized = normalizeToolProposal(item, now);
    if (!normalized) return null;
    const signature = JSON.stringify([normalized.toolId, normalized.summary, normalized.input]);
    if (signatures.has(signature)) return null;
    signatures.add(signature);
    items.push(normalized);
  }
  if (automationBatchDescription(items).length > 2600) return null;
  return { toolId: "automation_batch", toolVersion: 1, summary, items, createdAt: now };
}

function consumeProposal(sql, chatId) {
  sql.exec("UPDATE chat_state SET proposal = NULL, revision = revision + 1 WHERE chat_id = ?", chatId);
}

function githubReady(env, requireGrant = false) {
  return typeof env.GITHUB_DISPATCH_TOKEN === "string" && env.GITHUB_DISPATCH_TOKEN.trim().length > 0 &&
    /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(env.GITHUB_OWNER ?? "") && /^[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO ?? "") &&
    (!requireGrant || (typeof env.TASK_RESULT_SECRET === "string" && env.TASK_RESULT_SECRET.trim().length > 0));
}

const registry = new Map([
  ["site_edit", Object.freeze({
    id: "site_edit",
    version: 1,
    confirmationLabel: "✅ 确认推送修改",
    description: "按用户要求修改 Midnight Arcade 的 index.html、games/、css/、js/ 静态资源，可新增游戏。确认后由 GitHub 工作流读取相关源码并执行；涉及首页、共享样式等较大改动时还可能要求审核补丁后发布。不能修改 Worker、工作流、部署配置或任意其它仓库。",
    requiredFields: ["input.prompt"],
    validate: siteEdit,
    describe(proposal) {
      return proposal.input.prompt;
    },
    execute({ store, sql, update, proposal, chat, confirmedReply }) {
      if (!githubReady(store.env)) {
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
  ["project_edit", Object.freeze({
    id: "project_edit",
    version: 1,
    confirmationLabel: "✅ 确认修改整个项目",
    description: "一次性新增或修改当前仓库文本源码、测试、文档与普通配置（含 Worker 与 Wrangler），不再采用旧网站任务的5文件250行限制。禁止删除文件、访问密钥/环境文件/凭据及生成物，.github/ 和根 AGENTS.md 保持只读。确认后由 GitHub 执行并报告，是否部署取决于项目部署链。",
    requiredFields: ["input.prompt"],
    validate: projectEdit,
    describe(proposal) {
      const verbatimNote = typeof proposal.fullPrompt === "string" && proposal.fullPrompt.length > proposal.input.prompt.length
        ? "\n\n（已完整绑定你本轮发送的 " + proposal.fullPrompt.length + " 字原始详细规范，确认后无损直达执行器）"
        : "";
      const header = typeof proposal.previewBranch === "string" && proposal.previewBranch
        ? "完整项目权限（基于预览分支 " + proposal.previewBranch + " 叠加第 " + (proposal.previewRound ?? 2) + " 轮修改，不删除）：\n"
        : "完整项目权限（新增/修改，不删除）：\n";
      return header + proposal.input.prompt + verbatimNote +
        "\n\n确认后执行。可新增或修改仓库文本源码、测试、文档与普通配置（含 Worker 与 Wrangler）；禁止删除文件、访问密钥/环境文件/凭据及生成物，.github/ 和根 AGENTS.md 保持只读。";
    },
    execute({ store, sql, update, proposal, confirmedReply }) {
      if (!githubReady(store.env, true)) {
        return { reply: "项目修改暂时无法派发，GitHub 配置待检查。提案已保留。" };
      }
      const modelId = normalizeChatModel(proposal.modelId);
      if (!modelId) return { reply: "这个提案没有有效的模型记录，请重新发送需求。" };
      const executionPrompt = typeof proposal.fullPrompt === "string" &&
        proposal.fullPrompt.trim().length > 0 && proposal.fullPrompt.trim().length <= 12_000
        ? proposal.fullPrompt.trim()
        : proposal.input.prompt;
      const activePreview = typeof store.activeProjectPreview === "function" ? store.activeProjectPreview(update.chatId) : null;
      const targetPreviewBranch = activePreview?.preview_branch ?? null;
      const enqueued = store.enqueueTask(update.updateId, update.chatId, executionPrompt, modelId, "project_add_modify_v1", targetPreviewBranch);
      if (!enqueued) return {};
      consumeProposal(sql, update.chatId);
      const removeMessageIds = [proposal.messageId, enqueued.supersededMessageId].filter((id) => Number.isSafeInteger(id) && id > 0);
      return {
        reply: targetPreviewBranch
          ? "已开始在预览分支 " + targetPreviewBranch + " 上执行新一轮修改，完成后会发送更新后的预览卡片。"
          : confirmedReply,
        removeMessageId: proposal.messageId,
        ...(removeMessageIds.length > 1 ? { removeMessageIds } : {}),
        announce: update.kind === "callback",
      };
    },
  })],
  ["reminder_create", Object.freeze({
    id: "reminder_create",
    version: 1,
    confirmationLabel: "✅ 确认设置提醒",
    description: "设置一次 Telegram 提醒，明确时间和正文后生成提案；确认才保存。时间须带时区，正文最多 500 字；有效提前量及名额见 limits。",
    requiredFields: ["input.due_at", "input.message"],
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
  ["site_automation", Object.freeze({
    id: "site_automation",
    version: 1,
    confirmationLabel: "✅ 授权自动运行",
    description: "按固定指令和安排时选择的模型定时修改网站，一次确认授权后续运行。只可改已有 games/[A-Za-z0-9_-]+.html 或 js/{snake,memory,game2048,reaction,neon-blocks,whack}.js；每次最多 5 个文件、250 行改动，禁止新增或删除文件、修改首页和共享样式。超出边界或执行失败会停止；首次时间、频率、次数须完整。",
    requiredFields: ["input.prompt", "input.first_at", "input.frequency", "input.weekdays", "input.max_runs"],
    validate: siteAutomation,
    describe(proposal) {
      const input = proposal.input;
      const first = new Date(input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
      const frequency = input.frequency === "once" ? "仅执行一次"
        : input.frequency === "daily" ? "每天执行" : "每周执行（周" + input.weekdays.join("、") + "）";
      return "定时自动化：" + proposal.summary + "\n工具：网站修改\n首次运行（北京时间）:" + first +
        "\n计划：" + frequency + "，最多 " + input.maxRuns + " 次\n" +
        "自动执行指令：\n" + input.prompt +
        "\n\n确认即授权后续自动运行，无需逐次确认。自动任务仅修改现有 games/*.html 和游戏专属 js/*.js；不能新增或删除文件，不能改首页或全站样式。每次最多 5 个文件、250 行；超出边界会失败并暂停。可随时用 /automations 管理。";
    },
    execute({ store, sql, update, proposal }) {
      const modelId = normalizeChatModel(proposal.modelId);
      if (!githubReady(store.env, true) || !modelId) {
        return { reply: "自动化配置尚未就绪（派发密钥、签名密钥或模型快照缺失），提案仍保留。" };
      }
      const created = store.createAutomation(update.updateId, update.chatId, proposal);
      if (!created) return { reply: "自动化未能创建。请检查活动任务数量和频率限制，提案仍然有效。" };
      consumeProposal(sql, update.chatId);
      return {
        reply: "已创建定时自动化「" + created.summary + "」。首次运行：" + created.firstLabel +
          "（北京时间），最多 " + created.maxRuns + " 次。后续会自动执行并回报；失败或超出安全边界会暂停。" +
          "\n发送 /automations 查看、/pauseautomation ID 暂停、/resumeautomation ID 恢复或 /deleteautomation ID 终止。",
        removeMessageId: proposal.messageId,
        announce: update.kind === "callback",
      };
    },
  })],
  ["url_monitor_automation", Object.freeze({
    id: "url_monitor_automation",
    version: 1,
    confirmationLabel: "✅ 授权自动巡检",
    description: "定时检查 1–5 个公开 HTTPS 地址的状态。地址不能含账号密码、查询参数、片段或非标准端口；仅 HEAD 请求，最多等待 8 秒，不读正文、不跟随重定向、不调用模型。确认后按指定时间、频率和次数执行并发 Telegram 报告，不具备网页内容搜索能力。",
    requiredFields: ["input.urls", "input.first_at", "input.frequency", "input.weekdays", "input.max_runs"],
    validate: urlMonitorAutomation,
    describe(proposal) {
      const input = proposal.input;
      const first = new Date(input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
      const frequency = input.frequency === "once" ? "仅检查一次"
        : input.frequency === "daily" ? "每天检查" : "每周检查（周" + input.weekdays.join("、") + "）";
      return "定时只读网址巡检：" + proposal.summary + "\n首次检查（北京时间）：" + first +
        "\n计划：" + frequency + "，最多 " + input.maxRuns + " 次\n监控地址：\n" +
        input.urls.map((url) => "• " + url).join("\n") +
        "\n\n确认后按计划执行 HTTPS 状态检查并把结果发到 Telegram；不调用模型、不读取页面正文、不跟随重定向。";
    },
    execute({ store, sql, update, proposal }) {
      const modelId = normalizeChatModel(proposal.modelId);
      if (!modelId) return { reply: "创建巡检计划失败：当前模型快照缺失，提案仍保留。" };
      const created = store.createAutomation(update.updateId, update.chatId, proposal);
      if (!created) return { reply: "巡检计划未能创建。请检查活动计划数量和时间限制，提案仍然有效。" };
      consumeProposal(sql, update.chatId);
      return {
        reply: "已创建只读巡检「" + created.summary + "」。首次检查：" + created.firstLabel +
          "（北京时间），最多 " + created.maxRuns + " 次。可用 /automations 查看，或暂停、恢复、终止。",
        removeMessageId: proposal.messageId,
        announce: update.kind === "callback",
      };
    },
  })],
  ["project_automation", Object.freeze({
    id: "project_automation",
    version: 1,
    confirmationLabel: "✅ 授权完整项目自动修改",
    description: "按固定指令与安排时的模型定时新增或修改整个仓库的文本源码、测试、文档与普通配置（含 Worker 与 Wrangler），不再采用旧网站任务的5文件250行限制。禁止删除文件、访问密钥/环境文件/凭据及生成物，.github/ 和根 AGENTS.md 保持只读。执行时间、次数与名额遵循通用 limits；确认后无需逐次授权。",
    requiredFields: ["input.prompt", "input.first_at", "input.frequency", "input.weekdays", "input.max_runs"],
    validate: projectAutomation,
    describe(proposal) {
      const input = proposal.input;
      const first = new Date(input.firstAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
      const frequency = input.frequency === "once" ? "仅执行一次"
        : input.frequency === "daily" ? "每天执行" : "每周执行（周" + input.weekdays.join("、") + "）";
      return "定时完整项目自动修改：" + proposal.summary + "\n首次运行（北京时间）：" + first +
        "\n计划：" + frequency + "，最多 " + input.maxRuns + " 次\n固定指令：\n" + input.prompt +
        "\n\n确认后授权每次按同一模型运行。可新增或修改仓库文本源码、测试、文档与普通配置，包括 Worker 与 Wrangler；禁止删除文件、访问密钥/环境文件/凭据及生成物，.github/ 和根 AGENTS.md 保持只读。";
    },
    execute({ store, sql, update, proposal }) {
      const modelId = normalizeChatModel(proposal.modelId);
      if (!githubReady(store.env, true) || !modelId) {
        return { reply: "项目自动化配置尚未就绪，提案仍保留。" };
      }
      const created = store.createAutomation(update.updateId, update.chatId, proposal);
      if (!created) return { reply: "项目自动化未能创建。请检查活动计划名额与时间限制；提案仍保留。" };
      consumeProposal(sql, update.chatId);
      return {
        reply: "已创建完整项目自动化「" + created.summary + "」。首次运行：" + created.firstLabel +
          "（北京时间），最多 " + created.maxRuns + " 次。每次执行后会回报；用 /automations 可暂停、恢复或终止。",
        removeMessageId: proposal.messageId,
        announce: update.kind === "callback",
      };
    },
  })],
  ["automation_batch", Object.freeze({
    id: "automation_batch",
    version: 1,
    confirmationLabel: "✅ 保存并授权全部",
    description: "一次安排多项独立定时任务，items 可包含 site_automation、project_automation 和 url_monitor_automation。每项内容、时间、频率和次数均完整后展示整张清单；一次确认整组保存，任一项无效或名额不足则整组不保存。项数及总名额见 limits。",
    requiredFields: ["items"],
    validate: automationBatch,
    describe(proposal) {
      return automationBatchDescription(proposal.items);
    },
    execute({ store, sql, update, proposal }) {
      const modelId = normalizeChatModel(proposal.modelId);
      if (!modelId) return { reply: "自动任务组缺少模型记录，请重新整理计划。提案仍保留。", announce: update.kind === "callback" };
      if (proposal.items.some((item) => ["site_automation", "project_automation"].includes(item.toolId)) &&
          !githubReady(store.env, true)) {
        return { reply: "整组计划没有保存：代码任务的 GitHub 或授权配置尚未就绪，提案仍保留。",
          announce: update.kind === "callback" };
      }
      const created = store.createAutomationBatch(update.updateId, update.chatId, proposal);
      if (!created) return {
        reply: "整组计划没有保存。请确认活动计划名额和每项时间仍有效；没有部分执行，提案仍保留。",
        announce: update.kind === "callback",
      };
      consumeProposal(sql, update.chatId);
      const lines = created.map((item) => "• " + item.summary + " · " + item.firstLabel + "（北京时间）");
      return {
        reply: "已一次保存并授权 " + created.length + " 项自动任务：\n" + lines.join("\n") +
          "\n各项会按自己的时间独立执行并回报，可用 /automations 分别暂停、恢复或终止。",
        removeMessageId: proposal.messageId,
        announce: update.kind === "callback",
      };
    },
  })],
]);

export function normalizeToolProposal(value, now = Date.now()) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (value.tool === "site_edit" || Object.hasOwn(value, "prompt")) return siteEdit(value, now);
  if (value.tool === "project_edit") return projectEdit(value, now);
  if (value.tool === "reminder_create") return reminderCreate(value, now);
  if (value.tool === "site_automation") return siteAutomation(value, now);
  if (value.tool === "project_automation") return projectAutomation(value, now);
  if (value.tool === "url_monitor_automation") return urlMonitorAutomation(value, now);
  if (value.tool === "automation_batch") return automationBatch(value, now);
  return null;
}

export function getTool(toolId) {
  return registry.get(toolId) ?? null;
}

export function getToolCapabilities() {
  return [...registry.values()].map(({ id, version, confirmationLabel, description, requiredFields }) => ({
    id, version, confirmationLabel, description, requiredFields: [...requiredFields],
  }));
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
