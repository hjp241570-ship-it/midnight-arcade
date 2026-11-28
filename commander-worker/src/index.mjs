const TELEGRAM_SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";
const encoder = new TextEncoder();

function errorResponse(status, error, headers) {
  return Response.json({ ok: false, error }, { status, headers });
}

function matchesSecret(received, expected) {
  if (!received) return false;

  const receivedBytes = encoder.encode(received);
  const expectedBytes = encoder.encode(expected);
  return receivedBytes.length === expectedBytes.length &&
    crypto.subtle.timingSafeEqual(receivedBytes, expectedBytes);
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/telegram") {
      return errorResponse(404, "Not found");
    }
    if (request.method !== "POST") {
      return errorResponse(405, "Method not allowed", { Allow: "POST" });
    }

    if (!env.TELEGRAM_WEBHOOK_SECRET || !/^[1-9]\d*$/.test(env.ALLOWED_TG_ID ?? "")) {
      console.error("Missing Telegram webhook configuration");
      return errorResponse(503, "Webhook unavailable");
    }
    if (!matchesSecret(request.headers.get(TELEGRAM_SECRET_HEADER), env.TELEGRAM_WEBHOOK_SECRET)) {
      return errorResponse(401, "Unauthorized");
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return errorResponse(400, "Invalid JSON");
    }

    const message = update?.message;
    const senderId = message?.from?.id;
    const prompt = typeof message?.text === "string" ? message.text.trim() : "";
    if (
      message?.chat?.type !== "private" ||
      !Number.isSafeInteger(senderId) ||
      String(senderId) !== env.ALLOWED_TG_ID ||
      !prompt
    ) {
      return Response.json({ ok: true, dispatched: false });
    }

    if (
      !env.GITHUB_DISPATCH_TOKEN ||
      !/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(env.GITHUB_OWNER ?? "") ||
      !/^[A-Za-z0-9_.-]+$/.test(env.GITHUB_REPO ?? "")
    ) {
      console.error("Missing GitHub dispatch configuration");
      return errorResponse(503, "Dispatch unavailable");
    }

    const endpoint = "https://api.github.com/repos/" +
      encodeURIComponent(env.GITHUB_OWNER) + "/" + encodeURIComponent(env.GITHUB_REPO) +
      "/actions/workflows/evolve.yml/dispatches";

    let response;
    try {
      response = await fetch(endpoint, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer " + env.GITHUB_DISPATCH_TOKEN,
          "Content-Type": "application/json",
          "User-Agent": "midnight-arcade-commander",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        body: JSON.stringify({ ref: "main", inputs: { prompt } }),
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      console.error("Could not reach GitHub workflow dispatch");
      return errorResponse(502, "GitHub dispatch failed");
    }

    if (!response.ok) {
      console.error("GitHub workflow dispatch failed with status", response.status);
      return errorResponse(502, "GitHub dispatch failed");
    }

    return Response.json({ ok: true, dispatched: true });
  },
};
