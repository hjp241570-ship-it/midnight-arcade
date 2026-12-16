const onlineWindowMs = 90_000;
const queueLifetimeMs = 10 * 60_000;
const replayLifetimeMs = 24 * 60 * 60_000;
const retentionMs = 7 * 24 * 60 * 60_000;
const maximumImageBytes = 8 * 1024 * 1024;
const progressIntervalMs = 2_500;
const taskIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const finalStates = new Set(["sent", "failed", "delivery_unknown", "expired", "cancelled"]);
const phases = new Set(["waiting_comfy", "loading", "encoding", "generating", "sampling", "decoding", "saving", "uploading"]);
const timingKeys = new Set(["queue_ms", "comfy_ms", "encode_ms", "sample_ms", "decode_ms", "save_ms", "download_ms", "preupload_total_ms"]);
const phaseLabels = { queued: "等待电脑领取", waiting_comfy: "等待本地生成器空闲", loading: "准备模型", encoding: "编码提示词",
  generating: "生成中", sampling: "采样中", decoding: "解码图片", saving: "保存图片", uploading: "回传图片", sent: "已完成",
  failed: "失败", delivery_unknown: "图片发送结果待核实", expired: "排队超时", cancelled: "已取消" };

function failure(status, message, headers) {
  return Response.json({ ok: false, error: message }, { status, headers });
}
function object(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
function safeId(value) { return typeof value === "string" && taskIdPattern.test(value); }
function validSeed(value) { return Number.isSafeInteger(value) && value >= 0 && value < 2 ** 48; }
function version(data) { return data.protocol_version ?? 1; }
function validTimings(value) {
  return object(value) && Object.keys(value).length <= timingKeys.size &&
    Object.entries(value).every(([key, ms]) => timingKeys.has(key) && typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= 86_400_000);
}

export class ImageTasks {
  constructor(store) {
    this.store = store;
    this.sql = store.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS image_agent (id INTEGER PRIMARY KEY CHECK(id = 1), agent_id TEXT NOT NULL, last_seen INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS image_tasks (task_id TEXT PRIMARY KEY, update_id INTEGER NOT NULL UNIQUE, chat_id INTEGER NOT NULL, " +
      "prompt TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, state TEXT NOT NULL, agent_id TEXT, lease_token TEXT, " +
      "comfy_prompt_id TEXT, result_hash TEXT, retry_at INTEGER, send_tries INTEGER NOT NULL DEFAULT 0, telegram_message_id INTEGER)");
    this.addColumns("image_agent", { protocol_version: "INTEGER NOT NULL DEFAULT 1" });
    this.addColumns("image_tasks", {
      mode: "TEXT NOT NULL DEFAULT 'standard'", requires_v2: "INTEGER NOT NULL DEFAULT 0", seed: "INTEGER", replay_prompt: "TEXT", replay_until: "INTEGER",
      source_task_id: "TEXT", actions_consumed: "INTEGER NOT NULL DEFAULT 0", photo_file_id: "TEXT", timings: "TEXT",
      phase: "TEXT NOT NULL DEFAULT 'queued'", progress_value: "INTEGER", progress_max: "INTEGER",
      progress_enabled: "INTEGER NOT NULL DEFAULT 0", progress_message_id: "INTEGER", progress_version: "INTEGER NOT NULL DEFAULT 0",
      progress_sent_version: "INTEGER NOT NULL DEFAULT -1", progress_state: "TEXT NOT NULL DEFAULT 'idle'", progress_due_at: "INTEGER",
      progress_last_at: "INTEGER", progress_retry_at: "INTEGER", progress_tries: "INTEGER NOT NULL DEFAULT 0",
    });
    this.sql.exec("CREATE INDEX IF NOT EXISTS image_tasks_state ON image_tasks(state, created_at)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS image_progress_due ON image_tasks(progress_due_at)");
    this.sql.exec("UPDATE image_tasks SET state = 'delivery_unknown', phase = 'delivery_unknown', prompt = NULL, updated_at = ? WHERE state = 'sending'", Date.now());
    // Re-editing a known message is safe; an initial send with an unknown outcome must not be repeated.
    this.sql.exec("UPDATE image_tasks SET progress_state = CASE WHEN progress_message_id IS NULL THEN 'unknown' ELSE 'idle' END, " +
      "progress_due_at = CASE WHEN progress_message_id IS NULL THEN NULL ELSE ? END WHERE progress_state = 'sending'", Date.now());
  }

  addColumns(table, definitions) {
    const columns = new Set(this.sql.exec("PRAGMA table_info(" + table + ")").toArray().map((row) => row.name));
    for (const [name, type] of Object.entries(definitions)) {
      if (!columns.has(name)) this.sql.exec("ALTER TABLE " + table + " ADD COLUMN " + name + " " + type);
    }
  }

  cleanup() {
    const expired = this.sql.exec("UPDATE image_tasks SET state = 'expired', phase = 'expired', prompt = NULL, replay_prompt = NULL, updated_at = ? " +
      "WHERE state = 'queued' AND created_at < ? RETURNING *", Date.now(), Date.now() - queueLifetimeMs).toArray();
    for (const task of expired) this.dirty(task);
    this.sql.exec("UPDATE image_tasks SET replay_prompt = NULL WHERE replay_until < ?", Date.now());
    this.sql.exec("DELETE FROM image_tasks WHERE state IN ('sent','failed','delivery_unknown','expired','cancelled') AND updated_at < ?", Date.now() - retentionMs);
  }

  agent() { return this.store.first("SELECT * FROM image_agent WHERE id = 1"); }
  online() { const agent = this.agent(); return !!agent && agent.last_seen >= Date.now() - onlineWindowMs; }
  nextDue() { return this.store.first("SELECT MIN(progress_due_at) AS due FROM image_tasks").due; }

  dirty(task) {
    if (!task.progress_enabled || (task.progress_state === "unknown" && !task.progress_message_id)) return;
    const due = Math.max(Date.now(), (task.progress_last_at ?? 0) + progressIntervalMs, task.progress_retry_at ?? 0);
    this.sql.exec("UPDATE image_tasks SET progress_version = progress_version + 1, progress_due_at = ? WHERE task_id = ?", due, task.task_id);
  }

  enqueue(update, prompt, mode = "standard", seed = null, sourceTaskId = null) {
    if (!this.store.env.LOCAL_IMAGE_SECRET) return { reply: "本地生图尚未配置，请先完成电脑桥接程序的配对。" };
    if (!["standard", "preview"].includes(mode) || (seed !== null && !validSeed(seed))) return { reply: "生图参数无效。" };
    if (!prompt || prompt.length > 2000) return { reply: "用法：/draw 中文画面描述，或 /preview 中文描述（768 预览；最多 2000 字）。" };
    this.cleanup();
    if (!this.online()) return { reply: "生图电脑当前离线。请先打开电脑、ComfyUI 和生图桥接程序，再发送命令。" };
    const v2 = this.agent().protocol_version >= 2;
    if ((mode === "preview" || seed !== null) && !v2) return { reply: "电脑桥接程序需要更新后才能使用预览或同种子重做，请运行新版启动脚本。" };
    const { count } = this.store.first("SELECT COUNT(*) AS count FROM image_tasks WHERE state IN ('queued','claimed','sending','retry')");
    if (count >= 3) return { reply: "生图队列已满（最多 3 项），请等当前任务完成后再试。" };
    const inserted = this.store.first("INSERT INTO image_tasks " +
      "(task_id, update_id, chat_id, prompt, replay_prompt, replay_until, mode, requires_v2, seed, source_task_id, created_at, updated_at, state, progress_enabled, progress_due_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT(update_id) DO NOTHING RETURNING task_id",
      crypto.randomUUID(), update.updateId, update.chatId, prompt, prompt, Date.now() + replayLifetimeMs, mode, Number(mode === "preview" || seed !== null), seed,
      sourceTaskId, Date.now(), Date.now(), Number(v2), v2 ? Date.now() : null);
    return inserted ? { reply: (mode === "preview" ? "768 预览" : "1024 生图") + "任务已入队，完成后会把图片发到这里。\n任务：" +
      inserted.task_id.slice(0, 8), imageQueued: v2, imageTaskId: inserted.task_id } : {};
  }

  callback(update) {
    const task = this.store.first("SELECT * FROM image_tasks WHERE task_id = ? AND chat_id = ?", update.proposalId, update.chatId);
    if (!task) return { reply: "此图片操作已失效。" };
    if (update.action === "img_cancel") {
      if (task.progress_message_id !== update.messageId) return { reply: "此按钮不可用。" };
      if (task.state !== "queued") return { reply: task.state === "cancelled" ? "此排队任务已取消。" : "这项任务已开始或已结束，不能取消排队。" };
      this.sql.exec("UPDATE image_tasks SET state = 'cancelled', phase = 'cancelled', prompt = NULL, replay_prompt = NULL, updated_at = ? WHERE task_id = ?",
        Date.now(), task.task_id);
      this.dirty({ ...task, phase: "cancelled" });
      return { reply: "已取消排队中的生图任务。", removeMessageId: update.messageId };
    }
    if (task.state !== "sent" || task.telegram_message_id !== update.messageId || task.actions_consumed ||
        !task.replay_prompt || task.replay_until < Date.now()) return { reply: "此图片操作已使用或已过期，请发送新的生图命令。" };
    const action = update.action;
    if (!["img_more", "img_seed", "img_hd"].includes(action) || (action === "img_hd" && task.mode !== "preview") ||
        (action !== "img_more" && !validSeed(task.seed))) return { reply: "此图片操作不可用。" };
    const result = this.enqueue(update, task.replay_prompt, action === "img_hd" ? "standard" : task.mode,
      action === "img_more" ? null : task.seed, task.task_id);
    if (result.imageTaskId) {
      this.sql.exec("UPDATE image_tasks SET actions_consumed = 1 WHERE task_id = ?", task.task_id);
      return { ...result, removeMessageId: update.messageId };
    }
    return result;
  }

  status(chatId) {
    if (!this.store.env.LOCAL_IMAGE_SECRET) return "本地生图：尚未配置。";
    this.cleanup();
    const active = this.sql.exec("SELECT * FROM image_tasks WHERE chat_id = ? AND state IN ('queued','claimed','sending','retry') ORDER BY created_at,rowid", chatId).toArray();
    const recent = this.store.first("SELECT state FROM image_tasks WHERE chat_id = ? ORDER BY created_at DESC,rowid DESC LIMIT 1", chatId);
    const terminal = { sent: "最近一项图片已发送。", failed: "最近一项生图或图片发送失败。", expired: "最近一项排队已超时，请重新发送命令。",
      cancelled: "最近一项排队已取消。", delivery_unknown: "最近一项图片发送结果待核实，已停止自动重发；请检查聊天及电脑本地输出。" };
    return ["生图电脑：" + (this.online() ? "在线" : "离线"),
      ...(active.length ? active.map((task) => this.progressText(task)) : [terminal[recent?.state] ?? "当前没有生图任务。"])].join("\n");
  }

  validAgent(data) {
    return object(data) && data.agent_id === (this.store.env.LOCAL_IMAGE_AGENT_ID || "home-pc");
  }
  validVersion(data) { return Number.isInteger(version(data)) && [1, 2].includes(version(data)); }
  touch(agentId, protocolVersion) {
    this.sql.exec("INSERT INTO image_agent (id,agent_id,last_seen,protocol_version) VALUES (1,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET agent_id=excluded.agent_id,last_seen=excluded.last_seen,protocol_version=excluded.protocol_version",
      agentId, Date.now(), protocolVersion);
  }
  taskForAgent(task) {
    return { task_id: task.task_id, prompt: task.prompt, lease_token: task.lease_token, state: task.state,
      created_at: task.created_at, comfy_prompt_id: task.comfy_prompt_id, mode: task.mode, seed: task.seed };
  }
  claim(data) {
    if (!this.validAgent(data)) return failure(403, "Invalid agent");
    if (!this.validVersion(data)) return failure(400, "Invalid protocol version");
    return this.store.storage.transactionSync(() => {
      this.cleanup();
      this.touch(data.agent_id, version(data));
      const active = this.store.first("SELECT * FROM image_tasks WHERE state IN ('claimed','sending','retry') ORDER BY created_at,rowid LIMIT 1");
      if (active) {
        if (active.agent_id !== data.agent_id) return Response.json({ ok: true, task: null });
        if (version(data) < 2 && active.requires_v2) return failure(409, "Bridge update required");
        return Response.json({ ok: true, task: this.taskForAgent(active), newly_claimed: false });
      }
      const next = this.store.first("SELECT * FROM image_tasks WHERE state='queued' ORDER BY created_at,rowid LIMIT 1");
      if (!next) return Response.json({ ok: true, task: null });
      if (version(data) < 2 && next.requires_v2) return failure(409, "Bridge update required");
      const claimed = this.store.first("UPDATE image_tasks SET state='claimed',phase='waiting_comfy',agent_id=?,lease_token=?,updated_at=? " +
        "WHERE task_id=? AND state='queued' RETURNING *", data.agent_id, crypto.randomUUID(), Date.now(), next.task_id);
      if (claimed) this.dirty(claimed);
      return Response.json(claimed ? { ok: true, task: this.taskForAgent(claimed), newly_claimed: true } : { ok: true, task: null });
    });
  }
  owned(data) {
    if (!this.validAgent(data) || !safeId(data.task_id) || !safeId(data.lease_token)) return null;
    return this.store.first("SELECT * FROM image_tasks WHERE task_id=? AND agent_id=? AND lease_token=?", data.task_id, data.agent_id, data.lease_token);
  }
  heartbeat(data) {
    if (!this.validAgent(data)) return failure(403, "Invalid agent");
    if (!this.validVersion(data)) return failure(400, "Invalid protocol version");
    const hasTask = data.task_id !== undefined || data.lease_token !== undefined || data.comfy_prompt_id !== undefined;
    const hasProgress = data.phase !== undefined || data.progress_value !== undefined || data.progress_max !== undefined;
    if (hasProgress && (!hasTask || version(data) < 2 || !phases.has(data.phase))) return failure(400, "Invalid progress phase");
    if ((data.progress_value !== undefined || data.progress_max !== undefined) &&
        (!Number.isSafeInteger(data.progress_value) || !Number.isSafeInteger(data.progress_max) ||
        data.progress_value < 0 || data.progress_max < 1 || data.progress_max > 10000 || data.progress_value > data.progress_max)) {
      return failure(400, "Invalid progress values");
    }
    if (hasTask) {
      const task = this.owned(data);
      if (!task) return failure(403, "Invalid task ownership");
      if (data.comfy_prompt_id !== undefined && !safeId(data.comfy_prompt_id)) return failure(400, "Invalid ComfyUI prompt ID");
      if (task.comfy_prompt_id && data.comfy_prompt_id && task.comfy_prompt_id !== data.comfy_prompt_id) return failure(409, "ComfyUI prompt already bound");
      const phase = finalStates.has(task.state) ? task.phase : (data.phase ?? task.phase);
      const value = data.progress_value ?? null, maximum = data.progress_max ?? null;
      this.sql.exec("UPDATE image_tasks SET updated_at=?,comfy_prompt_id=COALESCE(comfy_prompt_id,?),phase=?,progress_value=?,progress_max=? WHERE task_id=?",
        Date.now(), data.comfy_prompt_id ?? null, phase, value, maximum, task.task_id);
      if (phase !== task.phase || value !== task.progress_value || maximum !== task.progress_max) this.dirty(task);
    }
    this.touch(data.agent_id, version(data));
    return Response.json({ ok: true });
  }

  progressText(task) {
    const label = task.state === "retry" ? "Telegram 限流，等待重试" : phaseLabels[task.phase] ?? "电脑处理中";
    const count = task.phase === "sampling" && task.progress_max ? " " + task.progress_value + "/" + task.progress_max : "";
    return (task.mode === "preview" ? "768 预览" : "1024 生图") + " · " + task.task_id.slice(0, 8) + "：" + label + count;
  }

  async processProgress() {
    const task = this.store.first("SELECT * FROM image_tasks WHERE progress_due_at <= ? ORDER BY progress_due_at LIMIT 1", Date.now());
    if (!task) return;
    const reserved = this.store.first("UPDATE image_tasks SET progress_state='sending',progress_due_at=NULL,progress_tries=progress_tries+1 " +
      "WHERE task_id=? AND progress_state!='sending' RETURNING *", task.task_id);
    if (!reserved) return;
    const editing = !!task.progress_message_id;
    const payload = { chat_id: task.chat_id, text: this.progressText(task),
      reply_markup: { inline_keyboard: task.state === "queued" ? [[{ text: "取消排队", callback_data: "img_cancel:" + task.task_id }]] : [] } };
    if (editing) payload.message_id = task.progress_message_id;
    let state = editing ? "idle" : "unknown", messageId = task.progress_message_id, retryAt = null, sentVersion = task.progress_sent_version;
    try {
      const response = await fetch("https://api.telegram.org/bot" + this.store.env.TELEGRAM_BOT_TOKEN + "/" +
        (editing ? "editMessageText" : "sendMessage"), { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), redirect: "manual", signal: AbortSignal.timeout(4000) });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) {
        messageId = editing ? messageId : (Number.isSafeInteger(result.result?.message_id) ? result.result.message_id : null);
        state = messageId ? "idle" : "unknown";
        sentVersion = task.progress_version;
      } else if (response.status === 429 && reserved.progress_tries < 3) {
        const seconds = result?.parameters?.retry_after;
        retryAt = Date.now() + Math.min(3600, Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 10) * 1000;
        state = "queued";
      } else if (editing && response.status === 400 && result?.description?.includes("message is not modified")) {
        state = "idle"; sentVersion = task.progress_version;
      } else if (response.status >= 400 && response.status < 500) state = "failed";
    } catch { /* Unknown initial sends must not be repeated. Known message edits remain safe. */ }
    const latest = this.store.first("SELECT * FROM image_tasks WHERE task_id=?", task.task_id);
    const changed = latest.progress_version > task.progress_version;
    const next = retryAt ?? ((changed && state === "idle") ? Date.now() + progressIntervalMs : null);
    this.sql.exec("UPDATE image_tasks SET progress_state=?,progress_message_id=?,progress_sent_version=?,progress_last_at=?,progress_retry_at=?,progress_due_at=?, " +
      "progress_tries=CASE WHEN ?='idle' THEN 0 ELSE progress_tries END WHERE task_id=?", state, messageId, sentVersion, Date.now(), retryAt, next, state, task.task_id);
  }

  resultButtons(task, seed) {
    if (!task.replay_prompt || task.replay_until < Date.now() || !(this.agent()?.protocol_version >= 2)) return undefined;
    const buttons = [{ text: "再来一张", callback_data: "img_more:" + task.task_id }];
    if (validSeed(seed)) buttons.push({ text: "同种子重做", callback_data: "img_seed:" + task.task_id });
    const rows = [buttons];
    if (task.mode === "preview" && validSeed(seed)) rows.push([{ text: "高清重绘 1024", callback_data: "img_hd:" + task.task_id }]);
    return { inline_keyboard: rows };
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
        Object.keys(data).some((key) => !["agent_id","task_id","lease_token","status","error","seed","comfy_prompt_id","timings"].includes(key)) ||
        (data.seed !== undefined && !validSeed(data.seed)) || (task.seed !== null && data.seed !== task.seed) ||
        (data.timings !== undefined && !validTimings(data.timings)) ||
        (data.comfy_prompt_id !== undefined && !safeId(data.comfy_prompt_id)) ||
        (task.comfy_prompt_id && data.comfy_prompt_id && task.comfy_prompt_id !== data.comfy_prompt_id)) return failure(400, "Invalid result metadata");
    let image;
    let bytes = new Uint8Array();
    if (data.status === "completed") {
      image = form.get("image");
      if (!(image instanceof File) || image.size === 0 || image.size > maximumImageBytes || !["image/png", "image/jpeg"].includes(image.type)) return failure(400, "Invalid image");
      bytes = new Uint8Array(await image.arrayBuffer());
      const png = bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71 && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10;
      const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
      if (!(image.type === "image/png" ? png : jpeg)) return failure(400, "Invalid image signature");
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hash = data.status + ":" + Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join("");
    const reservation = this.store.storage.transactionSync(() => {
      const latest = this.owned(data);
      if (latest.comfy_prompt_id && data.comfy_prompt_id && latest.comfy_prompt_id !== data.comfy_prompt_id) return failure(409, "ComfyUI prompt already bound");
      if (latest.seed !== null && data.seed !== latest.seed) return failure(409, "Seed already bound");
      if (latest.result_hash && latest.result_hash !== hash) return failure(409, "Result already bound");
      if (finalStates.has(latest.state)) return Response.json({ ok: true, state: latest.state });
      if (latest.state === "sending") return Response.json({ ok: true, state: "delivery_unknown" }, { status: 202 });
      if (latest.retry_at > Date.now()) return failure(429, "Retry later", { "Retry-After": String(Math.ceil((latest.retry_at - Date.now()) / 1000)) });
      this.sql.exec("UPDATE image_tasks SET state='sending',phase='uploading',result_hash=?,send_tries=send_tries+1,updated_at=?, " +
        "comfy_prompt_id=COALESCE(comfy_prompt_id,?),seed=COALESCE(seed,?),timings=COALESCE(timings,?) WHERE task_id=?",
        hash, Date.now(), data.comfy_prompt_id ?? null, data.seed ?? null, data.timings ? JSON.stringify(data.timings) : null, task.task_id);
      this.dirty(latest);
      return null;
    });
    if (reservation) return reservation;
    let state = "delivery_unknown", retryAfter = null, messageId = null, fileId = null;
    const seed = task.seed ?? data.seed;
    const endpoint = "https://api.telegram.org/bot" + this.store.env.TELEGRAM_BOT_TOKEN + "/";
    let init;
    if (image) {
      const upload = new FormData();
      upload.set("chat_id", String(task.chat_id));
      upload.set("caption", "本地生图完成 · " + task.task_id.slice(0, 8) + (task.mode === "preview" ? " · 768 预览" : " · 1024") +
        (seed === undefined || seed === null ? "" : "\n种子：" + seed) + "\n" + (task.prompt ?? task.replay_prompt ?? "").slice(0, 350));
      upload.set("photo", new Blob([bytes], { type: image.type }), image.type === "image/png" ? "image.png" : "image.jpg");
      const buttons = this.resultButtons(task, seed);
      if (buttons) upload.set("reply_markup", JSON.stringify(buttons));
      init = { body: upload };
    } else init = { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chat_id: task.chat_id,
      text: "本地生图失败，请检查电脑上的桥接程序和 ComfyUI。\n任务：" + task.task_id.slice(0, 8) }) };
    try {
      const response = await fetch(endpoint + (image ? "sendPhoto" : "sendMessage"), {
        ...init, method: "POST", redirect: "manual", signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (response.ok && result?.ok === true) {
        state = image ? "sent" : "failed";
        messageId = Number.isSafeInteger(result.result?.message_id) ? result.result.message_id : null;
        const photos = result.result?.photo;
        if (Array.isArray(photos) && typeof photos.at(-1)?.file_id === "string" && photos.at(-1).file_id.length <= 1024) fileId = photos.at(-1).file_id;
      } else if (response.status === 429) {
        if (this.owned(data).send_tries < 3) {
          state = "retry";
          const seconds = result?.parameters?.retry_after;
          retryAfter = Math.min(3600, Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 10);
        } else state = "failed";
      } else if (response.status >= 400 && response.status < 500) state = "failed";
    } catch { /* A lost reply is not proof that Telegram did not send the image. */ }
    this.sql.exec("UPDATE image_tasks SET state=?,phase=?,updated_at=?,retry_at=?,telegram_message_id=?,photo_file_id=?, " +
      "prompt=CASE WHEN ? IN ('sent','failed','delivery_unknown') THEN NULL ELSE prompt END WHERE task_id=?",
      state, state === "retry" ? "uploading" : state, Date.now(), retryAfter ? Date.now() + retryAfter * 1000 : null,
      messageId, fileId, state, task.task_id);
    this.dirty(this.store.first("SELECT * FROM image_tasks WHERE task_id=?", task.task_id));
    if (retryAfter) return failure(429, "Telegram rate limited", { "Retry-After": String(retryAfter) });
    return Response.json({ ok: true, state });
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    let response;
    if (path === "/bridge/images/result") response = await this.result(request);
    else {
      let data;
      try { data = await request.json(); } catch { return failure(400, "Invalid JSON"); }
      if (path === "/bridge/images/claim") response = this.claim(data);
      else if (path === "/bridge/images/heartbeat") response = this.heartbeat(data);
      else return failure(404, "Not found");
    }
    await this.store.schedule();
    return response;
  }
}
