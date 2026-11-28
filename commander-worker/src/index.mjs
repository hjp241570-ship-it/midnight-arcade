import { taskIdFromRunName, validTaskId } from "./task-store.mjs";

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

async function readBody(request) {
  if (Number(request.headers.get("Content-Length")) > maxBodyBytes) {
    throw new RangeError("Body too large");
  }

  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();

  const body = new Uint8Array(maxBodyBytes);
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return body.subarray(0, length);
      if (length + value.length > maxBodyBytes) {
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
  return env.TELEGRAM_WEBHOOK_SECRET && env.GITHUB_DISPATCH_TOKEN && env.TELEGRAM_BOT_TOKEN &&
    /^[1-9]\d*$/.test(env.ALLOWED_TG_ID ?? "") &&
    /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(env.GITHUB_OWNER ?? "") &&
    /^[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO ?? "");
}

function handleTelegram(payload, env) {
  const { message } = payload;
  const senderId = message?.from?.id;
  const chatId = message?.chat?.id;
  const prompt = typeof message?.text === "string" ? message.text.trim() : "";

  if (message?.chat?.type !== "private" || !isPositiveId(senderId) || !isPositiveId(chatId) ||
      String(senderId) !== env.ALLOWED_TG_ID || !prompt) {
    return Response.json({ ok: true, ignored: true });
  }
  if (!isPositiveId(payload.update_id) || prompt.length > 8192) {
    return error(400, "Invalid Telegram update");
  }

  return forward(env, "/register", { updateId: payload.update_id, chatId, prompt });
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

function handleGitHub(request, payload, env) {
  const run = payload.workflow_run;
  const repo = payload.repository?.full_name;
  if (request.headers.get("X-GitHub-Event") !== "workflow_run" || payload.action !== "completed" ||
      typeof repo !== "string" || repo.toLowerCase() !== (env.GITHUB_OWNER + "/" + env.GITHUB_REPO).toLowerCase() ||
      payload.workflow?.path !== ".github/workflows/evolve.yml" ||
      run?.head_branch !== "main" || run?.event !== "workflow_dispatch") {
    return Response.json({ ok: true, ignored: true });
  }
  if (!isPositiveId(run.id) || !isPositiveId(run.run_attempt) ||
      typeof run.conclusion !== "string" || !/^[a-z_]{1,32}$/.test(run.conclusion)) {
    return error(400, "Invalid workflow run");
  }

  return forward(env, "/completed", {
    taskId: taskIdFromRunName(run.display_title),
    runId: run.id,
    attempt: run.run_attempt,
    conclusion: run.conclusion,
  });
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (!["/telegram", "/callbacks/task-result", "/callbacks/github"].includes(path)) {
      return error(404, "Not found");
    }
    if (request.method !== "POST") return error(405, "Method not allowed", { Allow: "POST" });

    let signature;
    let secret;
    let prefix;
    if (path === "/telegram") {
      if (!telegramConfigurationReady(env)) return error(503, "Telegram intake unavailable");
      if (!telegramSecretMatches(
        request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET,
      )) return error(401, "Unauthorized");
    } else if (path === "/callbacks/task-result") {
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
      body = await readBody(request);
    } catch (cause) {
      return cause instanceof RangeError ? error(413, "Body too large") : error(400, "Unreadable body");
    }
    if (secret && !await verifyHmac(body, signature, secret, prefix)) return error(401, "Unauthorized");

    let payload;
    try {
      payload = parsePayload(body);
    } catch {
      return error(400, "Invalid JSON");
    }

    if (path === "/telegram") return handleTelegram(payload, env);
    if (path === "/callbacks/task-result") return handleTaskResult(payload, env);
    return handleGitHub(request, payload, env);
  },
};
