import { fetchModelCompletion } from "./model-usage.mjs";

const defaultBase = "https://api.deepseek.com/v1";
const defaultModel = "deepseek-flash";
export const modelTimeoutMs = 12_000;

const instructions = [
  "你是 Midnight Arcade 的 Telegram 助手。可以聊天、回答问题、讨论游戏点子，并起草网站修改。",
  "仅当用户正在要求或细化对该站点的实际修改时才生成草案。闲聊、建议或信息查询时 proposal 为 null。",
  "草案的 prompt 必须是独立、完整的中文修改指令，包含本轮与此前仍适用的要求。",
  "修改范围仅限 index.html、games/、css/ 和 js/。禁止声称任务已执行或发布。",
  "输出一个 JSON 对象，只包含 reply 和 proposal 两个键。不要输出代码围栏。",
  '示例 {"reply":"可以从两个赛道点子开始讨论。","proposal":null}',
  '示例 {"reply":"我已把你的要求整理成一份草案。","proposal":{"summary":"赛车暗黑风","prompt":"将 games/racing.html 调整为暗黑风格，保留现有触屏操作和玩法。"}}',
  "reply 最多 1500 字，summary 最多 160 字，prompt 最多 1800 字。",
].join("\n");

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value, limit) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > limit) throw new Error("Invalid model response field");
  return text;
}

export async function draftReply(env, text, history, previous) {
  if (!env.DEEPSEEK_API_KEY) throw new Error("Missing DEEPSEEK_API_KEY");

  const url = new URL(env.LLM_BASE_URL?.trim() || defaultBase);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid LLM_BASE_URL");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";

  const time = new Date(Date.now()).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const messages = [
    { role: "system", content: instructions + "\n当前时间（北京时间，Asia/Shanghai）：" + time },
    ...history.flatMap(({ user, assistant }) => [
      { role: "user", content: user },
      { role: "assistant", content: assistant },
    ]),
    {
      role: "user", content: previous
        ? JSON.stringify({ previousDraft: { summary: previous.summary, prompt: previous.prompt }, message: text })
        : text,
    },
  ];

  const model = env.LLM_MODEL?.trim() || defaultModel;
  const { response, data } = await fetchModelCompletion("telegram", model, url, {
    method: "POST",
    headers: { Authorization: "Bearer " + env.DEEPSEEK_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      messages,
      response_format: { type: "json_object" },
      max_tokens: 2048,
      ...(url.hostname === "api.deepseek.com" ? { thinking: { type: "disabled" } } : {}),
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(modelTimeoutMs),
  });
  if (!response.ok) throw new Error("Model request failed");

  const choice = data.choices?.[0];
  if (choice?.finish_reason !== "stop" || typeof choice.message?.content !== "string") {
    throw new Error("Incomplete model reply");
  }

  const output = JSON.parse(choice.message.content);
  if (!plainObject(output) || Object.keys(output).length !== 2 || !Object.hasOwn(output, "proposal")) {
    throw new Error("Invalid model reply");
  }
  const reply = boundedText(output.reply, 1500);
  if (output.proposal === null) return { reply, proposal: null };
  if (!plainObject(output.proposal) || Object.keys(output.proposal).length !== 2) {
    throw new Error("Invalid proposal");
  }
  return {
    reply,
    proposal: {
      summary: boundedText(output.proposal.summary, 160),
      prompt: boundedText(output.proposal.prompt, 1800),
    },
  };
}
