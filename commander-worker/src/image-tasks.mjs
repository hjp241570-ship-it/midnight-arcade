const onlineWindowMs = 90_000;
const queueLifetimeMs = 10 * 60_000;
const retentionMs = 7 * 24 * 60 * 60_000;
const maximumImageBytes = 8 * 1024 * 1024;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const finalStates = new Set(["sent", "failed", "delivery_unknown", "expired"]);

function failure(status, message, headers) {
  return Response.json({ ok: false, error: message }, { status, headers });
}

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeId(value) {
  return typeof value === "string" && taskIdPattern.test(value);
}

export class ImageTasks {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS image_agent (id INTEGER PRIMARY KEY CHECK(id = 1), " +
      "agent_id TEXT NOT NULL, last_seen INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS image_tasks (task_id TEXT PRIMARY KEY, " +
      "update_id INTEGER NOT NULL UNIQUE, chat_id INTEGER NOT NULL, prompt TEXT, created_at INTEGER NOT NULL, " +
      "updated_at INTEGER NOT NULL, state TEXT NOT NULL, agent_id TEXT, lease_token TEXT, " +
      "comfy_prompt_id TEXT, result_hash TEXT, retry_at INTEGER, send_tries INTEGER NOT NULL DEFAULT 0, " +
      "telegram_message_id INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS image_tasks_state ON image_tasks(state, created_at)");
    // A previous DO invocation may have stopped after Telegram accepted an image. Never resend it blindly.
    this.sql.exec("UPDATE image_tasks SET state = 'delivery_unknown', updated_at = ? WHERE state = 'sending'", Date.now());
  }

  cleanup() {
    this.sql.exec("UPDATE image_tasks SET state = 'expired', prompt = NULL, updated_at = ? " +
      "WHERE state = 'queued' AND created_at < ?", Date.now(), Date.now() - queueLifetimeMs);
    this.sql.exec("DELETE FROM image_tasks WHERE state IN ('sent','failed','delivery_unknown','expired') " +
      "AND updated_at < ?", Date.now() - retentionMs);
  }

  online() {
    const agent = this.store.first("SELECT last_seen FROM image_agent WHERE id = 1");
    return !!agent && agent.last_seen >= Date.now() - onlineWindowMs;
  }

  enqueue(update, prompt) {
    if (!this.store.env.LOCAL_IMAGE_SECRET) return { reply: "本地生图尚未配置，请先完成电脑桥接程序的配对。" };
    if (!prompt || prompt.length > 2000) return { reply: "用法：/draw 中文画面描述（最多 2000 字）。例如 /draw 雨窗边的一只橘猫" };
    this.cleanup();
    if (!this.online()) return { reply: "生图电脑当前离线。请先打开电脑、ComfyUI 和生图桥接程序，再发送 /draw。" };
    const { count } = this.store.first("SELECT COUNT(*) AS count FROM image_tasks " +
      "WHERE state IN ('queued','claimed','sending','retry')");
    if (count >= 3) return { reply: "生图队列已满（最多 3 项），请等当前任务完成后再试。" };
    const inserted = this.store.first("INSERT INTO image_tasks " +
      "(task_id, update_id, chat_id, prompt, created_at, updated_at, state) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'queued') ON CONFLICT(update_id) DO NOTHING RETURNING task_id",
    crypto.randomUUID(), update.updateId, update.chatId, prompt, Date.now(), Date.now());
    return inserted ? { reply: "生图任务已入队，完成后会把图片发到这里。通常约需 2–3 分钟。\n任务：" + inserted.task_id.slice(0, 8) } : {};
  }

  status(chatId) {
    if (!this.store.env.LOCAL_IMAGE_SECRET) return "本地生图：尚未配置。";
    this.cleanup();
    const counts = this.sql.exec("SELECT state, COUNT(*) AS count FROM image_tasks WHERE chat_id = ? " +
      "AND state IN ('queued','claimed','sending','retry') GROUP BY state", chatId).toArray();
    const labels = { queued: "等待电脑领取", claimed: "电脑处理中", sending: "正在回传图片", retry: "Telegram 限流，等待重试" };
    const recent = this.store.first("SELECT state FROM image_tasks WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1", chatId);
    const terminal = { sent: "最近一项图片已发送。", failed: "最近一项生图或图片发送失败。", expired: "最近一项排队已超时，请重新发送 /draw。",
      delivery_unknown: "最近一项图片发送结果待核实，已停止自动重发；请检查聊天及电脑本地输出。" };
    return ["生图电脑：" + (this.online() ? "在线" : "离线"),
      ...(counts.length ? counts.map(({ state, count }) => labels[state] + "：" + count + " 项")
        : [terminal[recent?.state] ?? "当前没有生图任务。"])].join("\n");
  }

  validAgent(data) {
    return object(data) && data.agent_id === (this.store.env.LOCAL_IMAGE_AGENT_ID || "home-pc");
  }

  touch(agentId) {
    this.sql.exec("INSERT INTO image_agent (id, agent_id, last_seen) VALUES (1, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET agent_id = excluded.agent_id, last_seen = excluded.last_seen", agentId, Date.now());
  }

  taskForAgent(task) {
    return { task_id: task.task_id, prompt: task.prompt, lease_token: task.lease_token,
      state: task.state, created_at: task.created_at, comfy_prompt_id: task.comfy_prompt_id };
  }

  claim(data) {
    if (!this.validAgent(data)) return failure(403, "Invalid agent");
    return this.store.storage.transactionSync(() => {
      this.cleanup();
      this.touch(data.agent_id);
      const active = this.store.first("SELECT * FROM image_tasks WHERE state IN ('claimed','sending','retry') " +
        "ORDER BY created_at, rowid LIMIT 1");
      if (active) return Response.json(active.agent_id === data.agent_id
        ? { ok: true, task: this.taskForAgent(active), newly_claimed: false }
        : { ok: true, task: null });
      const next = this.store.first("SELECT * FROM image_tasks WHERE state = 'queued' ORDER BY created_at, rowid LIMIT 1");
      if (!next) return Response.json({ ok: true, task: null });
      // Claim ownership never expires into a new execution: a disconnected PC must resume the same task.
      const claimed = this.store.first("UPDATE image_tasks SET state = 'claimed', agent_id = ?, lease_token = ?, " +
        "updated_at = ? WHERE task_id = ? AND state = 'queued' RETURNING *",
      data.agent_id, crypto.randomUUID(), Date.now(), next.task_id);
      return Response.json(claimed
        ? { ok: true, task: this.taskForAgent(claimed), newly_claimed: true }
        : { ok: true, task: null });
    });
  }

  owned(data) {
    if (!this.validAgent(data) || !safeId(data.task_id) || !safeId(data.lease_token)) return null;
    return this.store.first("SELECT * FROM image_tasks WHERE task_id = ? AND agent_id = ? AND lease_token = ?",
      data.task_id, data.agent_id, data.lease_token);
  }

  heartbeat(data) {
    if (!this.validAgent(data)) return failure(403, "Invalid agent");
    if (data.task_id !== undefined || data.lease_token !== undefined || data.comfy_prompt_id !== undefined) {
      const task = this.owned(data);
      if (!task) return failure(403, "Invalid task ownership");
      if (data.comfy_prompt_id !== undefined && !safeId(data.comfy_prompt_id)) return failure(400, "Invalid ComfyUI prompt ID");
      if (task.comfy_prompt_id && data.comfy_prompt_id && task.comfy_prompt_id !== data.comfy_prompt_id) {
        return failure(409, "ComfyUI prompt already bound");
      }
      this.sql.exec("UPDATE image_tasks SET updated_at = ?, comfy_prompt_id = COALESCE(comfy_prompt_id, ?) WHERE task_id = ?",
        Date.now(), data.comfy_prompt_id ?? null, task.task_id);
    }
    this.touch(data.agent_id);
    return Response.json({ ok: true });
  }

  async result(request) {
    let form, data;
    try {
      form = await request.formData();
      const metadata = form.get("metadata");
      if (typeof metadata !== "string" || metadata.length > 4096) return failure(400, "Invalid metadata");
      data = JSON.parse(metadata);
    } catch { return failure(400, "Invalid multipart result"); }
    const task = this.owned(data);
    if (!task) return failure(403, "Invalid task ownership");
    if (!["completed", "failed"].includes(data.status) ||
        Object.keys(data).some((key) => !["agent_id","task_id","lease_token","status","error","seed","comfy_prompt_id"].includes(key)) ||
        (data.seed !== undefined && (!Number.isSafeInteger(data.seed) || data.seed < 0)) ||
        (data.comfy_prompt_id !== undefined && !safeId(data.comfy_prompt_id)) ||
        (task.comfy_prompt_id && data.comfy_prompt_id && task.comfy_prompt_id !== data.comfy_prompt_id)) {
      return failure(400, "Invalid result metadata");
    }
    let image;
    let bytes = new Uint8Array();
    if (data.status === "completed") {
      image = form.get("image");
      if (!(image instanceof File) || image.size === 0 || image.size > maximumImageBytes ||
          !["image/png", "image/jpeg"].includes(image.type)) return failure(400, "Invalid image");
      bytes = new Uint8Array(await image.arrayBuffer());
      const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 &&
        bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10;
      const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
      if (!(image.type === "image/png" ? png : jpeg)) return failure(400, "Invalid image signature");
    }
    // Bind retries to the same actual result; no body or image bytes are persisted in SQLite.
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = data.status + ":" + Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("");
    const reservation = this.store.storage.transactionSync(() => {
      const latest = this.owned(data);
      if (latest.comfy_prompt_id && data.comfy_prompt_id && latest.comfy_prompt_id !== data.comfy_prompt_id) {
        return failure(409, "ComfyUI prompt already bound");
      }
      if (latest.result_hash && latest.result_hash !== hash) return failure(409, "Result already bound");
      if (finalStates.has(latest.state)) return Response.json({ ok: true, state: latest.state });
      if (latest.state === "sending") return Response.json({ ok: true, state: "delivery_unknown" }, { status: 202 });
      if (latest.retry_at > Date.now()) return failure(429, "Retry later", { "Retry-After": String(Math.ceil((latest.retry_at - Date.now()) / 1000)) });
      this.sql.exec("UPDATE image_tasks SET state = 'sending', result_hash = ?, send_tries = send_tries + 1, " +
        "updated_at = ?, comfy_prompt_id = COALESCE(comfy_prompt_id, ?) WHERE task_id = ?",
      hash, Date.now(), data.comfy_prompt_id ?? null, task.task_id);
      return null;
    });
    if (reservation) return reservation;

    let state = "delivery_unknown", retryAfter = null, messageId = null;
    const shortId = task.task_id.slice(0, 8);
    const endpoint = "https://api.telegram.org/bot" + this.store.env.TELEGRAM_BOT_TOKEN + "/";
    let init;
    if (image) {
      const upload = new FormData();
      upload.set("chat_id", String(task.chat_id));
      upload.set("caption", "本地生图完成 · " + shortId + (data.seed === undefined ? "" : "\n种子：" + data.seed) +
        "\n" + task.prompt.slice(0, 350));
      upload.set("photo", new Blob([bytes], { type: image.type }), image.type === "image/png" ? "image.png" : "image.jpg");
      init = { body: upload };
    } else {
      init = { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: task.chat_id,
        text: "本地生图失败，请检查电脑上的桥接程序和 ComfyUI。\n任务：" + shortId }) };
    }
    try {
      const response = await fetch(endpoint + (image ? "sendPhoto" : "sendMessage"), {
        ...init, method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) {
        state = image ? "sent" : "failed";
        messageId = Number.isSafeInteger(result.result?.message_id) ? result.result.message_id : null;
      } else if (response.status === 429) {
        const latest = this.owned(data);
        if (latest.send_tries < 3) {
          state = "retry";
          const seconds = result?.parameters?.retry_after;
          retryAfter = Math.min(3600, Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 10);
        } else state = "failed";
      } else if (response.status >= 400 && response.status < 500) state = "failed";
    } catch { /* A lost reply is not proof that Telegram did not send the image. */ }
    this.sql.exec("UPDATE image_tasks SET state = ?, updated_at = ?, retry_at = ?, telegram_message_id = ?, " +
      "prompt = CASE WHEN ? IN ('sent','failed','delivery_unknown') THEN NULL ELSE prompt END WHERE task_id = ?",
    state, Date.now(), retryAfter ? Date.now() + retryAfter * 1000 : null, messageId, state, task.task_id);
    if (retryAfter) return failure(429, "Telegram rate limited", { "Retry-After": String(retryAfter) });
    return Response.json({ ok: true, state });
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/bridge/images/result") return this.result(request);
    let data;
    try { data = await request.json(); } catch { return failure(400, "Invalid JSON"); }
    if (path === "/bridge/images/claim") return this.claim(data);
    if (path === "/bridge/images/heartbeat") return this.heartbeat(data);
    return failure(404, "Not found");
  }
}
