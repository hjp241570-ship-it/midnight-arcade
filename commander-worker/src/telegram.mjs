import { proposalConfirmationLabel } from "./tool-registry.mjs";

async function callTelegram(env, method, payload) {
  try {
    const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    if (response.status === 429) {
      const data = await response.json().catch(() => null);
      const seconds = data?.parameters?.retry_after;
      return { status: 429, retryAfterMs: Number.isSafeInteger(seconds) && seconds > 0 ? seconds * 1000 : 10_000 };
    }
    if (!response.ok) return { status: response.status };
    const data = await response.json();
    return { status: response.status, result: data?.ok === true ? data.result : null };
  } catch {
    // Delivery can be ambiguous after a network failure. Avoid resending the same update.
    return { status: null };
  }
}

export function sendTelegram(env, chatId, text, proposalId, proposalTool = "site_edit") {
  return callTelegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    ...(proposalId ? {
      reply_markup: { inline_keyboard: [[
        { text: proposalConfirmationLabel({ toolId: proposalTool }),
          callback_data: "confirm:" + proposalId },
        { text: "❌ 取消", callback_data: "cancel:" + proposalId },
      ]] },
    } : {}),
    link_preview_options: { is_disabled: true },
  });
}

export function sendTelegramReview(env, chatId, text, reviewId, { isProjectPreview = false } = {}) {
  return callTelegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: { inline_keyboard: [[
      { text: isProjectPreview ? "✅ 合并上线" : "✅ 确认发布此补丁", callback_data: "review_confirm:" + reviewId },
      { text: isProjectPreview ? "🗑️ 放弃预览" : "❌ 取消发布", callback_data: "review_cancel:" + reviewId },
    ]] },
    link_preview_options: { is_disabled: true },
  });
}

export function removeTelegramButtons(env, chatId, messageId) {
  return callTelegram(env, "editMessageReplyMarkup", {
    chat_id: chatId,
    message_id: messageId,
    reply_markup: { inline_keyboard: [] },
  });
}
