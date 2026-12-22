"""Paired outbound chat worker. Fixed local model, no cloud fallback or tools."""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time

MODEL = "R4C3R/qwen2.5-7b-instruct-heretic:q4_k_m"
IDENTITY = {"agent_id": "home-pc", "protocol_version": 1, "model": MODEL}
SYSTEM_PROMPT = "你是用户的中文聊天伙伴，聪明、自然、有主见。结合聊天历史准确理解用户的问题和上下文，给出具体、有用的回答；先说结论，再按需简要解释，避免空泛客套。不知道就说不知道，不要编造事实。只输出回复正文，不要输出 JSON 或任何内部思考。你没有执行命令、修改文件、联网、生图或安排任务的工具，不得声称已经执行这些操作。"


def _warm_seconds() -> int:
    try:
        value = int(os.environ.get("LOCAL_CHAT_KEEP_ALIVE_SECONDS", "120"))
    except ValueError:
        value = 120
    return max(0, min(1800, value))


WARM_SECONDS = _warm_seconds()
MAX_MESSAGES = 22
MESSAGE_BUDGET = 5600
FAST_POLL_SECONDS = 1.0
IDLE_POLL_SECONDS = 5.0


class OllamaClient:
    def __init__(self, url, http):
        self.url, self.http = url, http

    def request(self, path, payload=None, timeout=5):
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        response = self.http(self.url + path, data, {"Content-Type": "application/json"} if data else {}, timeout, maximum=65536)
        if response.status != 200 or not isinstance(response.payload, dict):
            raise ConnectionError("Local Ollama unavailable")
        return response.payload

    def online(self):
        try:
            return any(row.get("name", "").lower() == MODEL.lower() for row in self.request("/api/tags").get("models", []))
        except Exception:
            return False

    def loaded(self):
        return [row.get("name", "") for row in self.request("/api/ps").get("models", [])]

    def unload(self):
        if MODEL.lower() not in [name.lower() for name in self.loaded()]:
            return True
        self.request("/api/generate", {"model": MODEL, "keep_alive": 0, "stream": False}, timeout=15)
        return MODEL.lower() not in [name.lower() for name in self.loaded()]

    def chat(self, messages):
        if not isinstance(messages, list) or not messages or len(messages) > MAX_MESSAGES:
            raise ValueError("Invalid local chat context")
        for message in messages:
            if (not isinstance(message, dict) or set(message) != {"role", "content"}
                    or message["role"] not in {"system", "user", "assistant"} or not isinstance(message["content"], str)):
                raise ValueError("Invalid chat message")
        # Override the Worker-side system prompt locally so tuning takes effect
        # without waiting for a Worker deploy; the Worker copy is kept in sync.
        messages = [dict(message) for message in messages]
        for message in messages:
            if message["role"] == "system":
                message["content"] = SYSTEM_PROMPT
        # Match Worker JSON.stringify: UTF-8, compact separators, after prompt replacement.
        if len(json.dumps(messages, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) > MESSAGE_BUDGET:
            raise ValueError("Local chat context too large")
        data = self.request("/api/chat", {"model": MODEL, "messages": messages, "stream": False,
                           "keep_alive": WARM_SECONDS, "options": {"num_ctx": 6144, "num_predict": 768, "temperature": 0.4}}, timeout=180)
        message = data.get("message", {})
        text = message.get("content")
        if (data.get("model", "").lower() != MODEL.lower() or data.get("done") is not True
                or data.get("done_reason") not in {"stop", "length"} or message.get("tool_calls")
                or not isinstance(text, str) or not text.strip()):
            raise ValueError("Incomplete local response")
        # Bound Telegram UTF-16 length as well as the local response journal.
        text = text.strip()
        encoded = text.encode("utf-16-le")
        if len(encoded) > 5600:
            text = encoded[:5600].decode("utf-16-le", errors="ignore").rstrip() + "…"
        if data.get("done_reason") == "length":
            text += "\n（本地回复已到长度上限，可让我继续。）"
        return {"reply": text, "prompt_tokens": data.get("prompt_eval_count"), "completion_tokens": data.get("eval_count")}


class GpuCoordinator:
    def __init__(self, ollama, comfy):
        self.ollama, self.comfy = ollama, comfy
        self.release_requested = False
        self.chat_started = False
        self.phase = "idle"

    def prepare_chat(self):
        self.phase = "waiting_gpu"
        try:
            loaded = self.ollama.loaded()
            if any(name.lower() != MODEL.lower() for name in loaded):
                self.phase = "waiting_other_model"
                return False
            if MODEL.lower() in [name.lower() for name in loaded]:
                # A warm chat model already owns the VRAM; skip the ComfyUI release round trip.
                if self.comfy.online() and not self.comfy.idle():
                    self.release_requested = False
                    return False
                self.release_requested = False
                return True
            if not self.comfy.online():
                return True
            if not self.comfy.idle():
                self.release_requested = False
                return False
            if not self.release_requested:
                # ComfyUI applies these flags between prompts, never cancels a graph.
                self.comfy.json("/free", {"unload_models": True, "free_memory": True})
                self.release_requested = True
                return False
            stats = self.comfy.json("/system_stats")
            devices = [d for d in stats.get("devices", []) if d.get("type") == "cuda"]
            ready = bool(devices) and all(d.get("torch_vram_total", 2**63) < 128 * 1024**2
                and d.get("vram_free", 0) >= min(6 * 1024**3, d.get("vram_total", 0) * .85) for d in devices)
            if not ready:
                self.release_requested = False
            return ready
        except Exception:
            return False

    def after_chat(self, *, warm: bool):
        self.release_requested = False
        if warm:
            # Inference completed cleanly. Keep the model resident so the next
            # chat avoids a multi-second reload; image tasks unload it explicitly.
            self.chat_started = False
            self.phase = "idle"
            return
        # A timeout or failed response leaves inference state uncertain: fall back
        # to the conservative unload before any image work may share the GPU.
        try:
            self.chat_started = not self.ollama.unload()
        except Exception:
            self.chat_started = True
        self.phase = "idle" if not self.chat_started else "waiting_gpu"

    def prepare_image(self):
        self.release_requested = False
        try:
            loaded = self.ollama.loaded()
            if any(name.lower() != MODEL.lower() for name in loaded):
                self.phase = "waiting_other_model"
                return False  # Do not evict manually loaded, unrelated models.
            if loaded and not self.ollama.unload():
                return False
            self.chat_started = False
            return True
        except Exception:
            # Existing image use remains available without Ollama. A lost
            # in-flight chat, however, must be resolved before sharing its GPU.
            return not self.chat_started


class ChatBridge:
    def __init__(self, config, worker, ollama, gpu, *, clock=time.time, log=None):
        self.config, self.worker, self.ollama, self.gpu = config, worker, ollama, gpu
        self.clock, self.log = clock, log or (lambda *args, **kwargs: None)
        self.db = sqlite3.connect(config.state_dir / "local-chat.sqlite3")
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE IF NOT EXISTS replies (task_id TEXT PRIMARY KEY, lease TEXT NOT NULL, state TEXT NOT NULL, result TEXT)")
        self.db.commit()
        self.db.execute("DELETE FROM replies WHERE state='completed' AND rowid NOT IN (SELECT rowid FROM replies ORDER BY rowid DESC LIMIT 1000)")
        self.db.commit()
        self.active = None
        self.phase = "idle"
        self.last_pulse = float("-inf")
        self.hot_until = 0.0
        self.pulse_lock = threading.Lock()

    def poll_delay(self) -> float:
        if (self.active is not None or self.clock() < self.hot_until
                or self.gpu.phase in {"waiting_gpu", "waiting_other_model"}):
            return FAST_POLL_SECONDS
        return IDLE_POLL_SECONDS

    def pulse(self):
        with self.pulse_lock:
            if self.clock() - self.last_pulse < 20:
                return
            available = self.ollama.online()
            result = self.worker.json("/bridge/chat/heartbeat", {**IDENTITY, "available": available,
                "phase": self.phase if available else "offline"})
            if result.status == 200:
                self.last_pulse = self.clock()

    def save(self, task, state, result=None):
        self.db.execute("INSERT INTO replies (task_id,lease,state,result) VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET state=excluded.state,result=excluded.result",
                        (task["task_id"], task["lease_token"], state, json.dumps(result, ensure_ascii=False) if result else None))
        self.db.commit()

    def tick(self, image_active=None):
        if image_active:
            self.hot_until = 0.0
        self.phase = "image" if image_active else self.phase
        try:
            self.pulse()
        except Exception as exc:
            self.log("local_chat_heartbeat_unavailable", reason=type(exc).__name__)
            return
        if self.active is None:
            response = self.worker.json("/bridge/chat/claim", IDENTITY)
            if response.status != 200 or not isinstance(response.payload, dict):
                return
            task = response.payload.get("task")
            if task is None:
                self.phase = "image" if image_active else "idle"
                return
            import re
            if (not isinstance(task, dict) or not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", task.get("task_id", ""))
                    or not isinstance(task.get("lease_token"), str) or task.get("model") != MODEL
                    or not isinstance(task.get("deadline"), int)):
                raise ValueError("Invalid local chat claim")
            row = self.db.execute("SELECT * FROM replies WHERE task_id=?", (task["task_id"],)).fetchone()
            if row is not None and row["lease"] != task["lease_token"]:
                raise ValueError("Local chat lease changed")
            self.active = task
            if row is None:
                if response.payload.get("newly_claimed") is True:
                    self.save(task, "queued")
                    self.hot_until = self.clock() + WARM_SECONDS
                else:
                    self.save(task, "result", {"error": "generation_interrupted"})
            elif row["state"] == "generating":
                self.save(task, "result", {"error": "generation_interrupted"})
        task = self.active
        row = self.db.execute("SELECT * FROM replies WHERE task_id=?", (task["task_id"],)).fetchone()
        if row["state"] == "completed":
            self.active = None
            return
        if row["state"] == "queued":
            if task["deadline"] <= self.clock() * 1000:
                self.save(task, "result", {"error": "generation_timeout"})
            elif image_active or not self.gpu.prepare_chat():
                self.phase = "image" if image_active else self.gpu.phase
                return
            else:
                current = self.worker.json("/bridge/chat/claim", {**IDENTITY, "task_id": task["task_id"], "lease_token": task["lease_token"]})
                if current.status != 200 or not isinstance(current.payload, dict) or not current.payload.get("ok"):
                    return
                owned = current.payload.get("task")
                if not owned or owned.get("task_id") != task["task_id"] or owned.get("lease_token") != task["lease_token"]:
                    self.save(task, "completed")
                    self.active = None
                    self.phase = "idle"
                    return
                self.phase = "generating"
                self.save(task, "generating")  # Persist before the only inference call.
                self.gpu.chat_started = True
                success = False
                try:
                    result = self.ollama.chat(task["messages"])
                    success = True
                except TimeoutError:
                    result = {"error": "generation_timeout"}
                except Exception as exc:
                    self.log("local_chat_generation_failed", task_id=task["task_id"], reason=type(exc).__name__)
                    result = {"error": "generation_failed"}
                finally:
                    self.gpu.after_chat(warm=success and WARM_SECONDS > 0)
                self.save(task, "result", result)
                self.hot_until = self.clock() + WARM_SECONDS
        row = self.db.execute("SELECT * FROM replies WHERE task_id=?", (task["task_id"],)).fetchone()
        if row["state"] == "result":
            self.phase = "returning"
            result = self.worker.json("/bridge/chat/result", {**IDENTITY, "task_id": task["task_id"],
                "lease_token": task["lease_token"], **json.loads(row["result"])})
            if result.status == 200 and isinstance(result.payload, dict) and result.payload.get("ok") or result.status == 409:
                self.save(task, "completed")  # Clear reply content after acknowledgement.
                self.active = None
                self.phase = "idle"
                self.log("local_chat_completed", task_id=task["task_id"])

    def close(self):
        self.db.close()
