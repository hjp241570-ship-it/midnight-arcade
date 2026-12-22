export const localChatModel = "R4C3R/qwen2.5-7b-instruct-heretic:q4_k_m";
const lifetime = 5 * 60_000, onlineWindow = 90_000;
export const localChatMaxMessages = 22, localChatMessageBudget = 5600;
const historyTurns = (localChatMaxMessages - 2) / 2, messageBudget = localChatMessageBudget;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const phases = new Set(["idle", "waiting_gpu", "generating", "returning", "image", "offline", "waiting_other_model"]);
const failures = new Set(["generation_failed", "generation_timeout", "generation_interrupted", "invalid_response", "model_unavailable"]);
const bytes = (value) => new TextEncoder().encode(value).length;
function excerpt(text, limit, tail = false) {
  if (bytes(text) <= limit) return text;
  let low = 0, high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytes(tail ? text.slice(-middle) : text.slice(0, middle)) <= limit) low = middle; else high = middle - 1;
  }
  return low ? (tail ? text.slice(-low) : text.slice(0, low)) : "";
}
const error = (status, message) => Response.json({ ok: false, error: message }, { status });
export const localOfflineReply = "本地 Qwen 电脑当前离线，或 Ollama/桥接未就绪。请启动电脑、Ollama 和桥接后重发；当前仍选择本地模型，不会自动切换收费模型。";

export function localMessages(text, history = []) {
  if (typeof text !== "string" || !text.trim() || bytes(text) > 2200) throw new RangeError("本地聊天单条消息请控制在约 700 个汉字以内，较长内容请分段发送。");
  const system = { role: "system", content: "你是用户的中文聊天伙伴，聪明、自然、有主见。结合聊天历史准确理解用户的问题和上下文，给出具体、有用的回答；先说结论，再按需简要解释，避免空泛客套。不知道就说不知道，不要编造事实。只输出回复正文，不要输出 JSON 或任何内部思考。你没有执行命令、修改文件、联网、生图或安排任务的工具，不得声称已经执行这些操作。" };
  const turns = history.slice(-historyTurns).filter((turn) => typeof turn?.user === "string" && (turn.assistant === null || typeof turn.assistant === "string"))
    .map((turn) => [{ role: "user", content: turn.user }, ...(turn.assistant === null ? [] : [{ role: "assistant", content: turn.assistant }])]);
  const current = { role: "user", content: text };
  let messages = [system, ...turns.flat(), current];
  while (turns.length > 1 && bytes(JSON.stringify(messages)) > messageBudget) {
    turns.shift(); messages = [system, ...turns.flat(), current];
  }
  if (turns.length && bytes(JSON.stringify(messages)) > messageBudget) {
    const remaining = messageBudget - bytes(JSON.stringify([system, current])) - 120;
    if (remaining >= 240) {
      const previous = turns[0], user = excerpt(previous[0].content, Math.min(800, Math.floor(remaining / 3)));
      const assistant = previous[1] ? excerpt(previous[1].content, remaining - bytes(user), true) : null;
      messages = [system, { role: "user", content: user }, ...(assistant === null ? [] : [{ role: "assistant", content: assistant }]), current];
    } else messages = [system, current];
  }
  if (bytes(JSON.stringify(messages)) > messageBudget) throw new RangeError("本地聊天消息过长，请分段发送。");
  return messages;
}

export class LocalChat {
  constructor(store) {
    this.store = store; this.sql = store.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS local_chat_agent (id INTEGER PRIMARY KEY CHECK(id=1), agent_id TEXT NOT NULL, last_seen INTEGER NOT NULL, available INTEGER NOT NULL, phase TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS local_chat_tasks (task_id TEXT PRIMARY KEY, update_id INTEGER UNIQUE, created_at INTEGER NOT NULL, deadline INTEGER NOT NULL, state TEXT NOT NULL, payload TEXT, agent_id TEXT, lease_token TEXT, probe_reply TEXT)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS local_chat_due ON local_chat_tasks(state,deadline)");
  }
  online() {
    const agent = this.store.first("SELECT * FROM local_chat_agent WHERE id=1");
    return !!this.store.env.LOCAL_IMAGE_SECRET && !!agent?.available && agent.last_seen >= Date.now() - onlineWindow;
  }
  status() {
    if (!this.store.env.LOCAL_IMAGE_SECRET) return "本地 Qwen：尚未配置电脑配对。";
    if (!this.online()) return "本地 Qwen：离线（不会自动切换收费模型）。";
    const agent = this.store.first("SELECT phase FROM local_chat_agent WHERE id=1");
    const labels = { idle: "空闲", waiting_gpu: "等待生图释放显存", generating: "正在回复", returning: "回传回复", image: "生图占用显存，聊天等待", waiting_other_model: "其它本地模型占用显存" };
    return "本地 Qwen：在线 · " + (labels[agent.phase] ?? "就绪") + "。";
  }
  nextDue() { return this.store.first("SELECT MIN(deadline) AS due FROM local_chat_tasks WHERE state IN ('queued','claimed')")?.due; }
  enqueue(job, history) {
    if (!this.online()) return localOfflineReply;
    if (this.store.first("SELECT COUNT(*) AS n FROM local_chat_tasks WHERE state IN ('queued','claimed')").n >= 3) return "本地聊天队列已满，请稍后再试；没有切换收费模型。";
    let messages;
    try { messages = localMessages(job.user_text, history); } catch (cause) { return cause.message; }
    this.sql.exec("INSERT INTO local_chat_tasks (task_id,update_id,created_at,deadline,state,payload) VALUES (?,?,?,?,'queued',?) ON CONFLICT(update_id) DO NOTHING",
      crypto.randomUUID(), job.update_id, Date.now(), Date.now() + lifetime, JSON.stringify(messages));
    // The local task owns its deadline. A waiting computer must not block the
    // normal conversation queue or be mistaken for a restarted cloud request.
    this.sql.exec("UPDATE telegram_updates SET due_at=NULL WHERE update_id=? AND state='processing'", job.update_id);
    return null;
  }
  cancelChat(chatId, preserve = false) {
    const tasks = this.sql.exec("SELECT local_chat_tasks.* FROM local_chat_tasks JOIN telegram_updates USING(update_id) WHERE telegram_updates.chat_id=? AND local_chat_tasks.state IN ('queued','claimed')", chatId).toArray();
    for (const task of tasks) {
      const job = this.store.first("SELECT * FROM telegram_updates WHERE update_id=?", task.update_id);
      if (preserve) this.store.conversation.recordReply(job, null, localOfflineReply);
      else this.sql.exec("UPDATE telegram_updates SET state='stale',due_at=NULL,user_text=NULL,reply=NULL,image=NULL WHERE update_id=? AND state='processing'", task.update_id);
      this.sql.exec("UPDATE local_chat_tasks SET state='cancelled',payload=NULL WHERE task_id=?", task.task_id);
    }
  }
  expire() {
    const expired = this.sql.exec("SELECT * FROM local_chat_tasks WHERE state IN ('queued','claimed') AND deadline<=?", Date.now()).toArray();
    for (const task of expired) {
      if (task.update_id !== null) {
        const job = this.store.first("SELECT * FROM telegram_updates WHERE update_id=?", task.update_id);
        if (job) this.store.conversation.recordReply(job, null, "本地聊天等待或回复超时，已停止本次请求。请检查电脑及显存状态后重发；没有自动切换收费模型。");
      }
      this.sql.exec("UPDATE local_chat_tasks SET state='failed',payload=NULL WHERE task_id=?", task.task_id);
    }
    this.sql.exec("DELETE FROM local_chat_tasks WHERE deadline<? AND state NOT IN ('queued','claimed')", Date.now() - 7 * 24 * 60 * 60_000);
  }
  valid(data) {
    return data && data.agent_id === (this.store.env.LOCAL_IMAGE_AGENT_ID || "home-pc") &&
      data.protocol_version === 1 && data.model === localChatModel;
  }
  heartbeat(data) {
    if (!this.valid(data) || typeof data.available !== "boolean" || !phases.has(data.phase)) return error(400, "Invalid local chat heartbeat");
    this.sql.exec("INSERT INTO local_chat_agent (id,agent_id,last_seen,available,phase) VALUES (1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET agent_id=excluded.agent_id,last_seen=excluded.last_seen,available=excluded.available,phase=excluded.phase",
      data.agent_id, Date.now(), Number(data.available), data.phase);
    return Response.json({ ok: true });
  }
  claim(data) {
    if (!this.valid(data)) return error(403, "Invalid local chat agent");
    this.expire();
    if (data.task_id) {
      const owned = this.store.first("SELECT * FROM local_chat_tasks WHERE task_id=? AND agent_id=? AND lease_token=? AND state='claimed'",
        data.task_id, data.agent_id, data.lease_token ?? "");
      return Response.json({ ok: true, newly_claimed: false, task: owned ? { task_id: owned.task_id,
        lease_token: owned.lease_token, deadline: owned.deadline, messages: JSON.parse(owned.payload), model: localChatModel } : null });
    }
    if (!this.online()) return Response.json({ ok: true, task: null });
    let task = this.store.first("SELECT * FROM local_chat_tasks WHERE state='claimed' ORDER BY created_at,rowid LIMIT 1");
    let newlyClaimed = false;
    if (!task) {
      task = this.store.first("SELECT * FROM local_chat_tasks WHERE state='queued' ORDER BY created_at,rowid LIMIT 1");
      if (task) {
        const lease = crypto.randomUUID();
        this.sql.exec("UPDATE local_chat_tasks SET state='claimed',agent_id=?,lease_token=? WHERE task_id=? AND state='queued'", data.agent_id, lease, task.task_id);
        task = { ...task, state: "claimed", agent_id: data.agent_id, lease_token: lease }; newlyClaimed = true;
      }
    }
    return Response.json({ ok: true, newly_claimed: newlyClaimed, task: task ? { task_id: task.task_id,
      lease_token: task.lease_token, deadline: task.deadline, messages: JSON.parse(task.payload), model: localChatModel } : null });
  }
  result(data) {
    if (!this.valid(data) || !idPattern.test(data.task_id ?? "") || typeof data.lease_token !== "string") return error(400, "Invalid local chat result");
    const task = this.store.first("SELECT * FROM local_chat_tasks WHERE task_id=? AND agent_id=? AND lease_token=?", data.task_id, data.agent_id, data.lease_token);
    if (!task) return error(409, "Local chat lease does not match");
    if (!["queued", "claimed"].includes(task.state)) return Response.json({ ok: true, state: task.state });
    if (task.deadline <= Date.now()) { this.expire(); return Response.json({ ok: true, state: "failed" }); }
    const failed = failures.has(data.error);
    if (!failed && (typeof data.reply !== "string" || !data.reply.trim() || data.reply.length > 3000)) return error(400, "Invalid local reply");
    if (data.proposal || data.tool_calls || (data.error && !failed)) return error(400, "Local chat cannot execute tools");
    if (task.update_id !== null) {
      const job = this.store.first("SELECT * FROM telegram_updates WHERE update_id=?", task.update_id);
      if (job) {
        this.store.conversation.recordReply(job, failed ? null : { reply: data.reply.trim(), proposal: null },
          failed ? "本地模型本次回复失败，未自动重试或切换收费模型。请检查电脑上的 Ollama 和桥接程序后重发。" : undefined);
        this.store.recordModelUsage(job.chat_id, { update_id: job.update_id, call_index: 1, requested_model: localChatModel,
          response_model: localChatModel, outcome: failed ? data.error : "received", http_status: 200,
          prompt_tokens: this.count(data.prompt_tokens), completion_tokens: this.count(data.completion_tokens) });
      }
    }
    this.sql.exec("UPDATE local_chat_tasks SET state=?,payload=NULL,probe_reply=? WHERE task_id=?",
      failed ? "failed" : "completed", task.update_id === null && !failed ? data.reply.trim() : null, task.task_id);
    return Response.json({ ok: true, state: failed ? "failed" : "completed" });
  }
  count(value) { return Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000 ? value : null; }
  probe(data) {
    if (!this.valid(data)) return error(403, "Invalid probe agent");
    this.expire();
    if (data.task_id) {
      const task = this.store.first("SELECT state,probe_reply FROM local_chat_tasks WHERE task_id=? AND update_id IS NULL", data.task_id);
      return task ? Response.json({ ok: true, state: task.state, reply: task.probe_reply }) : error(404, "Unknown probe");
    }
    if (!this.online()) return error(503, "Local chat computer offline");
    const count = this.store.first("SELECT COUNT(*) AS n FROM local_chat_tasks WHERE state IN ('queued','claimed')").n;
    if (count >= 3) return error(429, "Local chat queue busy");
    const taskId = crypto.randomUUID();
    this.sql.exec("INSERT INTO local_chat_tasks (task_id,created_at,deadline,state,payload) VALUES (?,?,?,'queued',?)", taskId,
      Date.now(), Date.now() + lifetime, JSON.stringify(localMessages("只回复上一轮提到的测试代号，不要解释。",
        [{ user: "本轮测试代号是 LOCAL_CHAT_OK。", assistant: "记住了，本轮测试代号是 LOCAL_CHAT_OK。" }])));
    return Response.json({ ok: true, task_id: taskId });
  }
  async fetch(request) {
    let data;
    try { data = await request.json(); } catch { return error(400, "Invalid JSON"); }
    const action = new URL(request.url).pathname.split("/").at(-1);
    let response;
    this.store.storage.transactionSync(() => {
      response = action === "heartbeat" ? this.heartbeat(data) : action === "claim" ? this.claim(data)
        : action === "result" ? this.result(data) : action === "probe" ? this.probe(data) : error(404, "Not found");
    });
    await this.store.schedule(); return response;
  }
}
