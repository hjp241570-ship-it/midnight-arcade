import { taskIdFromPublishRunName, taskIdFromRunName, validTaskId } from "./task-store.mjs";
import { validPitfallList } from "./pitfall-memory.mjs";
import { removeTelegramButtons, sendTelegram } from "./telegram.mjs";
import { normalizeChatModel } from "./chat-models.mjs";
import { parseTelegramMedia } from "./telegram-media.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxBodyBytes = 128 * 1024;

function error(status, message, headers) {
  return Response.json({ ok: false, error: message }, { status, headers });
}

function telegramSecretMatches(received, expected) {
  const left = encoder.encode(received ?? "");
  const right = encoder.encode(expected);
  return left.length === right.length && crypto.subtle.timingSafeEqual(left, right);
}

async function readBody(request, limit = maxBodyBytes) {
  if (Number(request.headers.get("Content-Length")) > limit) {
    throw new RangeError("Body too large");
  }

  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();

  const body = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return body.subarray(0, length);
      if (length + value.length > limit) {
        await reader.cancel();
        throw new RangeError("Body too large");
      }
      body.set(value, length);
      length += value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

async function verifyHmac(body, supplied, secret, prefix = "") {
  const hex = /^sha256=([a-f0-9]{64})$/i.exec(supplied ?? "")?.[1];
  if (!hex) return false;

  const signature = Uint8Array.from(hex.match(/../g), (byte) => Number.parseInt(byte, 16));
  const prefixBytes = encoder.encode(prefix);
  const signed = new Uint8Array(prefixBytes.length + body.length);
  signed.set(prefixBytes);
  signed.set(body, prefixBytes.length);
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
  );
  return crypto.subtle.verify("HMAC", key, signature, signed);
}

function parsePayload(body) {
  const value = JSON.parse(decoder.decode(body));
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new SyntaxError("Expected a JSON object");
  }
  return value;
}

function isPositiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function forward(env, path, value) {
  return env.TASK_STORE.getByName("midnight-arcade").fetch("https://task-store.internal" + path, {
    method: "POST",
    body: JSON.stringify(value),
  });
}

function telegramConfigurationReady(env) {
  return env.TELEGRAM_WEBHOOK_SECRET && env.TELEGRAM_BOT_TOKEN &&
    /^[1-9]\d*$/.test(env.ALLOWED_TG_ID ?? "") &&
    /^[1-9]\d*$/.test(env.ALLOWED_TG_CHAT_ID ?? env.ALLOWED_TG_ID);
}

async function handleTelegram(payload, env, ctx) {
  const callback = payload.callback_query;
  const message = callback ? callback.message : payload.message;
  const senderId = callback ? callback.from?.id : message?.from?.id;
  const chatId = message?.chat?.id;

  if (message?.chat?.type !== "private" || !isPositiveId(senderId) || !isPositiveId(chatId) ||
      String(senderId) !== env.ALLOWED_TG_ID ||
      String(chatId) !== (env.ALLOWED_TG_CHAT_ID ?? env.ALLOWED_TG_ID)) {
    return Response.json({ ok: true, ignored: true });
  }
  if (!isPositiveId(payload.update_id)) {
    return error(400, "Invalid Telegram update");
  }

  const update = { updateId: payload.update_id, chatId };
  if (callback) {
    if (typeof callback.id !== "string" || !callback.id || callback.id.length > 128) {
      return error(400, "Invalid Telegram callback ID");
    }
    const [action, proposalId, extra, overflow] = typeof callback.data === "string" ? callback.data.split(":") : [];
    const modelId = action === "model" ? normalizeChatModel(proposalId) : null;
    const validModel = action === "model" && modelId === proposalId && validTaskId(extra) && overflow === undefined;
    const validExisting = ["confirm", "cancel", "review_confirm", "review_cancel"].includes(action) &&
      validTaskId(proposalId) && extra === undefined;
    const validImage = ["img_cancel", "img_more", "img_seed", "img_hd"].includes(action) &&
      validTaskId(proposalId) && extra === undefined && overflow === undefined;
    if ((!validModel && !validExisting && !validImage) || !isPositiveId(message.message_id) ||
        encoder.encode(callback.data ?? "").length > 64) {
      return Response.json({
        method: "answerCallbackQuery", callback_query_id: callback.id, text: "此按钮不可用。",
      });
    }
    Object.assign(update, { kind: "callback", action, proposalId, messageId: message.message_id,
      ...(validModel ? { modelId, menuId: extra } : {}) });
  } else {
    const media = parseTelegramMedia(message);
    const text = media?.text ?? (typeof message.text === "string" ? message.text.trim() : "");
    if (!text) return Response.json({ ok: true, ignored: true });
    if (text.length > 8192) return error(400, "Invalid Telegram message");
    Object.assign(update, { kind: "message", text, ...(media?.image ? { image: media.image } : {}),
      ...(media?.error ? { mediaError: media.error } : {}) });
  }

  const stored = await forward(env, "/telegram-update", update);
  if (!stored.ok) return stored;
  const { reply, removeMessageId, removeMessageIds, announce, imageQueued, reply_markup: replyMarkup } = await stored.json();
  for (const id of new Set([removeMessageId, ...(removeMessageIds ?? [])].filter(isPositiveId))) {
    ctx.waitUntil(removeTelegramButtons(env, chatId, id));
  }
  if (callback) {
    if (announce) ctx.waitUntil(sendTelegram(env, chatId, reply));
    // Telegram executes the acknowledgement directly from the successful webhook response.
    return Response.json({ method: "answerCallbackQuery", callback_query_id: callback.id, text: reply });
  }
  if (reply && !imageQueued) return Response.json({ method: "sendMessage", chat_id: chatId, text: reply,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
  return Response.json({ ok: true });
}

function handleTaskResult(payload, env) {
  const { task_id: taskId, run_id: runId, run_attempt: attempt, commit_sha: sha, summary, changed } = payload;
  if (!validTaskId(taskId) || !isPositiveId(runId) || !isPositiveId(attempt) ||
      typeof changed !== "boolean" || typeof summary !== "string" || summary.length > 500 ||
      (changed ? (typeof sha !== "string" || !/^[a-f0-9]{40}$/.test(sha)) : sha !== null)) {
    return error(400, "Invalid task result");
  }
  return forward(env, "/result", { taskId, runId, attempt, sha, summary: summary.trim(), changed });
}

function handleAutomationAuthorize(payload, env) {
  const { task_id: taskId, automation_id: automationId, run_id: runId, run_attempt: attempt } = payload;
  if (!validTaskId(taskId) || !validTaskId(automationId) || !isPositiveId(runId) || !isPositiveId(attempt)) {
    return error(400, "Invalid automation authorization");
  }
  return forward(env, "/automation-authorize", { taskId, automationId, runId, attempt });
}

function handleProjectAuthorize(payload, env) {
  const { task_id: taskId, run_id: runId, run_attempt: attempt } = payload;
  if (!validTaskId(taskId) || !isPositiveId(runId) || !isPositiveId(attempt)) {
    return error(400, "Invalid project authorization");
  }
  return forward(env, "/project-authorize", { taskId, runId, attempt });
}

function isPositiveOrZero(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function handleModelUsage(payload, env) {
  const { task_id: taskId, run_id: runId, run_attempt: attempt, calls, pitfalls } = payload;
  if (!validTaskId(taskId) || !isPositiveId(runId) || !isPositiveId(attempt) ||
      !Array.isArray(calls) || calls.length > 48 ||
      (pitfalls !== undefined && !validPitfallList(pitfalls)) ||
      calls.some((call) =>
        !call || !isPositiveId(call.call_index) ||
        typeof call.requested_model !== "string" || !/^[a-z0-9][a-z0-9._:/-]{0,119}$/i.test(call.requested_model) ||
        typeof call.outcome !== "string" || !/^[a-z0-9_]{1,32}$/i.test(call.outcome) ||
        ["http_status", "prompt_tokens", "prompt_cache_hit_tokens", "prompt_cache_miss_tokens",
          "completion_tokens", "reasoning_tokens"].some((key) =>
          call[key] !== null && call[key] !== undefined && !isPositiveOrZero(call[key])))) {
    return error(400, "Invalid model usage");
  }
  return forward(env, "/model-usage", {
    taskId, runId, attempt, calls,
    ...(Array.isArray(pitfalls) && pitfalls.length ? { pitfalls } : {}),
  });
}

function handleGitHub(request, payload, env) {
  const run = payload.workflow_run;
  const repo = payload.repository?.full_name;
  const workflow = payload.workflow?.path;
  const isPublish = workflow === ".github/workflows/publish-evolve.yml";
  if (request.headers.get("X-GitHub-Event") !== "workflow_run" || payload.action !== "completed" ||
      typeof repo !== "string" || repo.toLowerCase() !== (env.GITHUB_OWNER + "/" + env.GITHUB_REPO).toLowerCase() ||
      ![".github/workflows/evolve.yml", ".github/workflows/publish-evolve.yml"].includes(workflow) ||
      run?.head_branch !== "main" || run?.event !== "workflow_dispatch") {
    return Response.json({ ok: true, ignored: true });
  }
  if (!isPositiveId(run.id) || !isPositiveId(run.run_attempt) ||
      typeof run.conclusion !== "string" || !/^[a-z_]{1,32}$/.test(run.conclusion)) {
    return error(400, "Invalid workflow run");
  }

  return forward(env, isPublish ? "/publish-completed" : "/completed", {
    taskId: isPublish ? taskIdFromPublishRunName(run.display_title) : taskIdFromRunName(run.display_title),
    runId: run.id,
    attempt: run.run_attempt,
    conclusion: run.conclusion,
  });
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    const bridge = ["/bridge/images/claim", "/bridge/images/heartbeat", "/bridge/images/result",
      "/bridge/chat/claim", "/bridge/chat/heartbeat", "/bridge/chat/result", "/bridge/chat/probe"].includes(path);
    if (!bridge && !["/telegram", "/callbacks/task-result", "/callbacks/model-usage", "/callbacks/automation-authorize", "/callbacks/project-authorize",
      "/callbacks/review-ready", "/callbacks/github"].includes(path)) {
      return error(404, "Not found");
    }
    if (request.method !== "POST") return error(405, "Method not allowed", { Allow: "POST" });

    let signature;
    let secret;
    let prefix;
    if (bridge) {
      secret = env.LOCAL_IMAGE_SECRET;
      if (!secret) return error(503, "Image bridge unavailable");
      const timestamp = request.headers.get("X-Bridge-Timestamp") ?? "";
      if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
        return error(401, "Invalid bridge timestamp");
      }
      signature = request.headers.get("X-Bridge-Signature");
      prefix = timestamp + "." + path + ".";
    } else if (path === "/telegram") {
      if (!telegramConfigurationReady(env)) return error(503, "Telegram intake unavailable");
      if (!telegramSecretMatches(
        request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET,
      )) return error(401, "Unauthorized");
    } else if (path === "/callbacks/task-result" || path === "/callbacks/model-usage" ||
        path === "/callbacks/automation-authorize" || path === "/callbacks/project-authorize" ||
        path === "/callbacks/review-ready") {
      secret = env.TASK_RESULT_SECRET;
      if (!secret) return error(503, "Task callback unavailable");
      const timestamp = request.headers.get("X-Task-Timestamp") ?? "";
      if (!/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) {
        return error(401, "Invalid callback timestamp");
      }
      signature = request.headers.get("X-Task-Signature");
      prefix = timestamp + ".";
    } else {
      secret = env.GITHUB_WEBHOOK_SECRET;
      if (!secret) return error(503, "GitHub webhook unavailable");
      signature = request.headers.get("X-Hub-Signature-256");
    }

    let body;
    try {
      body = await readBody(request, path === "/bridge/images/result" ? 9 * 1024 * 1024 : maxBodyBytes);
    } catch (cause) {
      return cause instanceof RangeError ? error(413, "Body too large") : error(400, "Unreadable body");
    }
    if (secret && !await verifyHmac(body, signature, secret, prefix)) return error(401, "Unauthorized");
    if (bridge) {
      return env.TASK_STORE.getByName("midnight-arcade").fetch("https://task-store.internal" + path, {
        method: "POST", headers: { "Content-Type": request.headers.get("Content-Type") || "application/json" }, body,
      });
    }

    let payload;
    try {
      payload = parsePayload(body);
    } catch {
      return error(400, "Invalid JSON");
    }

    if (path === "/telegram") return handleTelegram(payload, env, ctx);
    if (path === "/callbacks/task-result") return handleTaskResult(payload, env);
    if (path === "/callbacks/model-usage") return handleModelUsage(payload, env);
    if (path === "/callbacks/automation-authorize") return handleAutomationAuthorize(payload, env);
    if (path === "/callbacks/project-authorize") return handleProjectAuthorize(payload, env);
    if (path === "/callbacks/review-ready") return forward(env, "/review-ready", payload);
    return handleGitHub(request, payload, env);
  },
};
