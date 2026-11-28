async function callTelegram(env, method, payload) {
  try {
    const response = await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/" + method, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    const data = await response.json();
    return data.ok === true ? data.result : null;
  } catch {
    // Delivery can be ambiguous after a network failure. Avoid resending the same update.
    return null;
  }
}

export function sendTelegram(env, chatId, text, proposalId) {
  return callTelegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    ...(proposalId ? {
      reply_markup: { inline_keyboard: [[
        { text: "✅ 确认推送修改", callback_data: "confirm:" + proposalId },
        { text: "❌ 取消", callback_data: "cancel:" + proposalId },
      ]] },
    } : {}),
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
