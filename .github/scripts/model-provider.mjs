const aliases = new Map([
  ["deepseek", "deepseek"],
  ["fangzhou", "fangzhou"], ["arcabox", "fangzhou"], ["方舟", "fangzhou"],
  ["sol62", "sol62"], ["gpt-6.2-sol", "sol62"],
  ["fangzhou63", "fangzhou63"], ["arcabox63", "fangzhou63"],
  ["fangzhou62", "fangzhou62"], ["arcabox62", "fangzhou62"],
  ["sol", "sol"], ["gpt-6.1-sol", "sol"],
  ["astra", "astra"], ["gpt-6-astra", "astra"],
  ["astra63", "astra63"], ["gpt-6.3-astra", "astra63"],
]);

const jarvisModels = { sol: "gpt-6.1-sol", sol62: "gpt-6.2-sol", astra: "gpt-6-astra", astra63: "gpt-6.3-astra" };
// Keep DeepSeek available as an explicit choice, but avoid unexpected charges
// for new chats that have not selected a model yet.
export const defaultChatModel = "sol";

export function normalizeChatModel(value) {
  return typeof value === "string" ? aliases.get(value.trim().toLowerCase()) ?? null : null;
}

export function chatModelConfig(env, value = defaultChatModel) {
  const id = normalizeChatModel(value);
  if (!id) throw new RangeError("Unknown chat model");
  if (["fangzhou", "fangzhou62", "fangzhou63"].includes(id)) return { id, model: id === "fangzhou63" ? "gpt-6.3-astra" : id === "fangzhou62" ? "gpt-6.2-sol" : "gpt-6.1-sol",
    api: "responses", imageInput: "responses", baseUrl: env.ARCABOX_BASE_URL?.trim() || "https://arcabox.org/v1",
    apiKey: env.ARCABOX_API_KEY, secretName: "ARCABOX_API_KEY",
    headers: { "x-openai-actor-authorization": "local-image-extension" }, timeoutMs: id === "fangzhou63" ? 120_000 : 60_000 };
  const external = id !== "deepseek";
  return {
    id,
    model: external ? jarvisModels[id] : env.LLM_MODEL?.trim() || "deepseek-flash",
    api: external ? "responses" : "chat_completions",
    // This identifies our request adapter; upstream image acceptance is checked by each response.
    imageInput: external ? "responses" : null,
    baseUrl: external ? env.JARVIS_BASE_URL?.trim() || "https://jarvisai.to/v1" : env.LLM_BASE_URL?.trim() || "https://api.deepseek.com/v1",
    apiKey: external ? env.JARVIS_API_KEY : env.DEEPSEEK_API_KEY,
    secretName: external ? "JARVIS_API_KEY" : "DEEPSEEK_API_KEY",
    // Astra's first tokens can arrive later than Sol's; allow one longer, bounded attempt.
    timeoutMs: id === "astra" || id === "astra63" ? 120_000 : external ? 60_000 : 12_000,
  };
}

export function chatModelOptions(env) {
  return ["deepseek", "sol", "astra", "astra63", "fangzhou", "sol62", "fangzhou62", "fangzhou63"].map((id) => {
    const config = chatModelConfig(env, id);
    return { id, model: config.model, configured: typeof config.apiKey === "string" && !!config.apiKey.trim() };
  });
}

export function chatModelLabel(env, value) {
  return chatModelConfig(env, value || defaultChatModel).model;
}

export function chatModelEndpoint(config) {
  const url = new URL(config.baseUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new TypeError("Invalid chat model base URL");
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + (config.api === "responses" ? "/responses" : "/chat/completions");
  return url;
}
