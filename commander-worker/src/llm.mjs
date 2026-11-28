import { fetchModelCompletion } from "./model-usage.mjs";

const defaultBase = "https://api.deepseek.com/v1";
const defaultModel = "deepseek-flash";
export const modelTimeoutMs = 12_000;

export class ModelReplyError extends Error {
  constructor(code, userMessage) {
    super(code);
    this.code = code;
    this.userMessage = userMessage;
  }
}

const modelHttpMessages = {
  401: "对话服务的 API 密钥无效，请检查 Worker 配置。",
  402: "模型账户余额不足，请检查 DeepSeek 开放平台。",
  429: "模型请求太频繁，请稍后再试。",
};

const instructions = [
  "你是 Midnight Arcade 的 Telegram 助手。可以聊天、回答问题、讨论游戏点子，并起草网站修改。",
  "最新用户输入的 message 是本轮原文，currentTimeBeijing 是北京时间，previousDraft（如有）供修改时参考。",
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
  return text.length <= limit ? text : "";
}

function parseReply(choice) {
  if (!choice) return { issue: "missing_choice" };
  if (choice.finish_reason !== "stop") return { issue: "incomplete_generation" };

  const content = choice.message?.content;
  if (typeof content !== "string" || !content.trim()) return { issue: "empty_content" };

  let value;
  try {
    value = JSON.parse(content);
  } catch {
    return { issue: "invalid_content_json" };
  }
  const reply = plainObject(value) && boundedText(value.reply, 1500);
  if (!reply) return { issue: "invalid_reply" };

  const output = { reply, proposal: null };
  if (Object.keys(value).length !== 2 || !Object.hasOwn(value, "proposal")) {
    return { output, issue: "invalid_response_fields" };
  }
  if (value.proposal === null) return { output };
  if (!plainObject(value.proposal) || Object.keys(value.proposal).length !== 2) {
    return { output, issue: "invalid_proposal" };
  }
  const summary = boundedText(value.proposal.summary, 160);
  const prompt = boundedText(value.proposal.prompt, 1800);
  if (!summary || !prompt) return { output, issue: "invalid_proposal" };
  return { output: { reply, proposal: { summary, prompt } } };
}

export async function draftReply(env, text, history, previous, updateId) {
  if (!env.DEEPSEEK_API_KEY) throw new Error("Missing DEEPSEEK_API_KEY");

  const url = new URL(env.LLM_BASE_URL?.trim() || defaultBase);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid LLM_BASE_URL");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/chat/completions";

  const time = new Date(Date.now()).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
  const input = { message: text, currentTimeBeijing: time };
  if (previous) input.previousDraft = { summary: previous.summary, prompt: previous.prompt };
  const messages = [
    { role: "system", content: instructions },
    ...history.flatMap(({ user, assistant }) => [
      { role: "user", content: user },
      { role: "assistant", content: JSON.stringify({ reply: assistant, proposal: null }) },
    ]),
    { role: "user", content: JSON.stringify(input) },
  ];

  const model = env.LLM_MODEL?.trim() || defaultModel;
  const signal = AbortSignal.timeout(modelTimeoutMs);
  for (let attempt = 1; attempt <= 2 && !signal.aborted; attempt++) {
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
      signal,
    });
    if (!response.ok) {
      throw new ModelReplyError("http_" + response.status, modelHttpMessages[response.status] ??
        (response.status >= 500 ? "模型服务暂时不可用，请稍后再试。" : undefined));
    }

    const { output, issue } = parseReply(data?.choices?.[0]);
    if (issue) console.warn({ event: "model_reply_validation", update_id: updateId, attempt, issue });
    if (output || issue === "incomplete_generation") return output ?? null;

    if (attempt === 1) {
      messages[0].content += '\n请重新生成简短的 JSON 回复。第一个字符必须是 {，最后一个是 }。' +
        '必须提供非空的 reply 字符串。普通对话必须明确写 "proposal":null。';
    }
  }
  return null;
}
