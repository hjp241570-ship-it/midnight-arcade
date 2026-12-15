"""Outbound-only Telegram/ComfyUI bridge. Python standard library; no Bot Token."""
from __future__ import annotations

import argparse
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from pathlib import Path

AGENT_ID = "home-pc"
MAX_IMAGE_BYTES = 8 * 1024 * 1024
MAX_JSON_BYTES = 8 * 1024 * 1024
POLL_SECONDS = 5
HEARTBEAT_SECONDS = 20
RECOVERY_SECONDS = 35
GENERATION_SECONDS = 1800
TERMINAL = {"sent", "failed", "delivery_unknown", "abandoned", "blocked"}
TASK_ID = re.compile(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
SAFE_ERRORS = {"submission_unknown", "generation_rejected", "generation_failed", "generation_timeout", "image_unavailable", "image_too_large", "invalid_image", "upload_rejected"}
MODEL_FILE = "lustify-v10-krea-turbo-Q4_0.gguf"
CLIP_FILE = "qwen3vl_4b_fp8_scaled.safetensors"
VAE_FILE = "qwen_image_vae.safetensors"


def log(event: str, **fields: object) -> None:
    # Never include prompts, credentials, response bodies or exception messages here.
    print(json.dumps({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "event": event, **fields}, ensure_ascii=False), flush=True)


def validate_url(value: str, *, local: bool) -> str:
    try:
        parsed = urllib.parse.urlsplit(value)
        hostname, port = parsed.hostname, parsed.port
    except ValueError:
        raise ValueError("Invalid endpoint") from None
    if (not hostname or parsed.username is not None or parsed.password is not None
            or parsed.query or parsed.fragment or parsed.path not in ("", "/")
            or "\\" in value or any(ord(c) < 33 for c in value)):
        raise ValueError("Endpoint must be an origin without credentials, path, query or fragment")
    if port is not None and not 1 <= port <= 65535:
        raise ValueError("Invalid endpoint port")
    if local:
        if parsed.scheme != "http":
            raise ValueError("ComfyUI must use loopback HTTP")
        try:
            loopback = ipaddress.ip_address(hostname).is_loopback
        except ValueError:
            loopback = hostname == "localhost"
        if not loopback:
            raise ValueError("ComfyUI must use a loopback address")
    elif parsed.scheme != "https":
        raise ValueError("Worker must use HTTPS")
    return value.rstrip("/")


@dataclass(frozen=True)
class Config:
    worker_url: str
    comfy_url: str
    secret: str = field(repr=False)
    state_dir: Path

    def __post_init__(self):
        object.__setattr__(self, "worker_url", validate_url(self.worker_url, local=False))
        object.__setattr__(self, "comfy_url", validate_url(self.comfy_url, local=True))
        if len(self.secret) < 32 or len(self.secret) > 4096 or any(c.isspace() for c in self.secret):
            raise ValueError("LOCAL_IMAGE_SECRET must contain 32–4096 non-whitespace characters")
        object.__setattr__(self, "state_dir", Path(self.state_dir).resolve())

    @classmethod
    def from_env(cls):
        return cls(os.environ.get("IMAGE_WORKER_URL", "https://commander-worker.hjp241570.workers.dev"),
                   os.environ.get("COMFY_URL", "http://127.0.0.1:8189"),
                   os.environ.get("LOCAL_IMAGE_SECRET", ""), Path(__file__).resolve().parent / "state")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


@dataclass
class HttpResult:
    status: int
    payload: object
    headers: dict = field(default_factory=dict)


def bounded_read(response, maximum: int) -> bytes:
    raw = response.read(maximum + 1)
    if len(raw) > maximum:
        raise ValueError("Response exceeds local limit")
    return raw


def http_request(url: str, data: bytes | None, headers: dict, timeout: int, *, maximum: int = MAX_JSON_BYTES, binary: bool = False) -> HttpResult:
    request_headers = {"User-Agent": "commander-local-image-bridge/1.0", **headers}
    req = urllib.request.Request(url, data=data, headers=request_headers)
    # A redirect must never carry the bridge signature to another host.
    opener = urllib.request.build_opener(NoRedirect())
    try:
        response = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        response = exc
    with response:
        raw = bounded_read(response, maximum)
        if binary:
            payload = raw
        else:
            try:
                payload = json.loads(raw) if raw else {}
            except (UnicodeDecodeError, json.JSONDecodeError):
                payload = {}
        return HttpResult(response.status, payload, {k.lower(): v for k, v in response.headers.items()})


def signature_headers(secret: str, path: str, body: bytes, timestamp: int | None = None) -> dict:
    if path not in {"/bridge/images/claim", "/bridge/images/heartbeat", "/bridge/images/result"}:
        raise ValueError("Unknown signed endpoint")
    stamp = str(int(time.time()) if timestamp is None else timestamp)
    digest = hmac.new(secret.encode("utf-8"), (stamp + "." + path + ".").encode() + body, hashlib.sha256).hexdigest()
    return {"X-Bridge-Timestamp": stamp, "X-Bridge-Signature": "sha256=" + digest}


class WorkerClient:
    def __init__(self, config: Config):
        self.config = config

    def send(self, path: str, body: bytes, content_type: str) -> HttpResult:
        headers = signature_headers(self.config.secret, path, body)
        headers["Content-Type"] = content_type
        return http_request(self.config.worker_url + path, body, headers, 45 if path.endswith("result") else 10, maximum=65536)

    def json(self, path: str, payload: dict) -> HttpResult:
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        return self.send(path, body, "application/json")

    def result(self, task: dict, metadata: dict, image: bytes | None) -> HttpResult:
        body, content_type = result_multipart(task["task_id"], metadata, image)
        return self.send("/bridge/images/result", body, content_type)


class ComfyClient:
    def __init__(self, config: Config):
        self.config = config

    def json(self, path: str, payload: dict | None = None) -> object:
        raw = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        result = http_request(self.config.comfy_url + path, raw, {"Content-Type": "application/json"} if raw else {}, 10)
        if not 200 <= result.status < 300:
            if payload is not None and 400 <= result.status < 500:
                raise SubmissionRejected()
            raise ConnectionError("ComfyUI API unavailable")
        return result.payload

    def online(self) -> bool:
        try:
            result = http_request(self.config.comfy_url + "/system_stats", None, {}, 3, maximum=65536)
            return result.status == 200 and isinstance(result.payload, dict)
        except Exception:
            return False

    def idle(self) -> bool:
        queue = self.json("/queue")
        return isinstance(queue, dict) and not queue.get("queue_running") and not queue.get("queue_pending")

    def submit(self, task: dict) -> str:
        result = self.json("/prompt", {"prompt": build_workflow(task["task_id"], task["prompt"], task["seed"]),
            "client_id": "telegram-local-" + task["task_id"],
            "extra_data": {"local_image_task_id": task["task_id"]}})
        prompt_id = result.get("prompt_id") if isinstance(result, dict) else None
        if not isinstance(prompt_id, str) or not TASK_ID.fullmatch(prompt_id):
            raise ConnectionError("Ambiguous ComfyUI submission")
        return prompt_id

    def recover(self, task_id: str) -> str | None:
        matches = set()
        queue = self.json("/queue")
        for item in queue.get("queue_running", []) + queue.get("queue_pending", []):
            if len(item) >= 4 and isinstance(item[3], dict) and item[3].get("local_image_task_id") == task_id:
                if isinstance(item[1], str) and TASK_ID.fullmatch(item[1]):
                    matches.add(item[1])
        history = self.json("/history?max_items=100")
        for prompt_id, result in history.items():
            prompt = result.get("prompt", [])
            if len(prompt) >= 4 and isinstance(prompt[3], dict) and prompt[3].get("local_image_task_id") == task_id:
                if TASK_ID.fullmatch(prompt_id):
                    matches.add(prompt_id)
        if len(matches) > 1:
            raise ValueError("Multiple matching submissions")
        return next(iter(matches), None)

    def history(self, prompt_id: str) -> dict | None:
        if not TASK_ID.fullmatch(prompt_id):
            raise ValueError("Invalid prompt identifier")
        return self.json("/history/" + prompt_id).get(prompt_id)

    def download(self, task_id: str, history: dict) -> bytes:
        images = history.get("outputs", {}).get("9", {}).get("images", [])
        if not images:
            raise InvalidImage("image_unavailable")
        image = images[0]
        filename = image.get("filename", "")
        if (image.get("type", "output") != "output" or image.get("subfolder") != "telegram-draw"
                or not re.fullmatch(re.escape(task_id) + r"_[0-9]+_\.(?:png|jpg|jpeg)", filename)):
            raise InvalidImage("invalid_image")
        query = urllib.parse.urlencode({"filename": filename, "subfolder": "telegram-draw", "type": "output"})
        result = http_request(self.config.comfy_url + "/view?" + query, None, {}, 15, maximum=MAX_IMAGE_BYTES, binary=True)
        if result.status != 200:
            raise InvalidImage("image_unavailable")
        image_mime(result.payload)
        return result.payload


class SubmissionRejected(Exception):
    pass


class InvalidImage(Exception):
    pass


def build_workflow(task_id: str, prompt: str, seed: int) -> dict:
    if not TASK_ID.fullmatch(task_id) or not isinstance(prompt, str) or not 1 <= len(prompt) <= 8192:
        raise ValueError("Invalid image task")
    if not isinstance(seed, int) or isinstance(seed, bool) or not 0 <= seed < 2**48:
        raise ValueError("Invalid seed")
    return {
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": MODEL_FILE}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": CLIP_FILE, "type": "krea2", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": VAE_FILE}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 0]}},
        "5": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["4", 0]}},
        "6": {"class_type": "EmptyLatentImage", "inputs": {"width": 1024, "height": 1024, "batch_size": 1}},
        "7": {"class_type": "KSampler", "inputs": {"seed": seed, "steps": 8, "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0, "model": ["1", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0]}},
        "8": {"class_type": "VAEDecode", "inputs": {"samples": ["7", 0], "vae": ["3", 0]}},
        "9": {"class_type": "SaveImage", "inputs": {"filename_prefix": "telegram-draw/" + task_id, "images": ["8", 0]}},
    }


def image_mime(image: bytes) -> str:
    if not isinstance(image, bytes) or len(image) > MAX_IMAGE_BYTES:
        raise InvalidImage("image_too_large")
    if len(image) >= 33 and image.startswith(b"\x89PNG\r\n\x1a\n") and image[12:16] == b"IHDR":
        width, height = int.from_bytes(image[16:20], "big"), int.from_bytes(image[20:24], "big")
        if 1 <= width <= 4096 and 1 <= height <= 4096 and width * height <= 4_194_304:
            return "image/png"
    if len(image) >= 4 and image.startswith(b"\xff\xd8\xff") and image.endswith(b"\xff\xd9"):
        return "image/jpeg"
    raise InvalidImage("invalid_image")


def result_multipart(task_id: str, metadata: dict, image: bytes | None) -> tuple[bytes, str]:
    if not TASK_ID.fullmatch(task_id):
        raise ValueError("Invalid task id")
    if metadata.get("task_id") != task_id or metadata.get("status") not in {"completed", "failed"}:
        raise ValueError("Invalid result metadata")
    if (metadata["status"] == "completed") != (image is not None):
        raise ValueError("Image/status mismatch")
    # Stable body across upload retries, including process restarts.
    boundary = "----TelegramLocalImage" + task_id.replace("-", "")
    prefix = ("--" + boundary + "\r\nContent-Disposition: form-data; name=\"metadata\"\r\n"
              "Content-Type: application/json\r\n\r\n").encode()
    body = prefix + json.dumps(metadata, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8") + b"\r\n"
    if image is not None:
        mime = image_mime(image)
        name = "image.png" if mime == "image/png" else "image.jpg"
        body += ("--" + boundary + '\r\nContent-Disposition: form-data; name="image"; filename="' + name + '"\r\nContent-Type: ' + mime + "\r\n\r\n").encode() + image + b"\r\n"
    body += ("--" + boundary + "--\r\n").encode()
    return body, "multipart/form-data; boundary=" + boundary


class Journal:
    def __init__(self, state_dir: Path):
        self.directory = state_dir.resolve()
        self.directory.mkdir(parents=True, exist_ok=True)
        self.results = self.directory / "results"
        self.results.mkdir(exist_ok=True)
        self.db = sqlite3.connect(self.directory / "tasks.sqlite3")
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS jobs (task_id TEXT PRIMARY KEY, lease_token TEXT NOT NULL, prompt TEXT, state TEXT NOT NULL, seed INTEGER NOT NULL, prompt_id TEXT, started_at REAL, updated_at REAL NOT NULL, image_file TEXT, error TEXT, next_upload_at REAL NOT NULL DEFAULT 0, upload_attempts INTEGER NOT NULL DEFAULT 0)")
        self.db.commit()

    def close(self):
        self.db.close()

    def get(self, task_id: str) -> dict | None:
        row = self.db.execute("SELECT * FROM jobs WHERE task_id=?", (task_id,)).fetchone()
        return dict(row) if row else None

    def admit(self, task: dict, now: float, *, newly_claimed: bool = False) -> dict:
        if (not isinstance(task, dict) or not isinstance(task.get("task_id"), str) or not TASK_ID.fullmatch(task["task_id"])
                or not isinstance(task.get("lease_token"), str) or not 16 <= len(task["lease_token"]) <= 512
                or not isinstance(task.get("prompt"), str) or not 1 <= len(task["prompt"]) <= 8192):
            raise ValueError("Invalid claimed task")
        remote_prompt = task.get("comfy_prompt_id")
        if remote_prompt is not None and (not isinstance(remote_prompt, str) or not TASK_ID.fullmatch(remote_prompt)):
            raise ValueError("Invalid remote ComfyUI identifier")
        current = self.get(task["task_id"])
        if current:
            if current["state"] not in TERMINAL:
                if current["lease_token"] != task["lease_token"]:
                    raise ValueError("Task lease changed unexpectedly")
                if remote_prompt and current.get("prompt_id") not in (None, remote_prompt):
                    raise ValueError("ComfyUI identifier changed unexpectedly")
                if remote_prompt and current["state"] in {"queued", "submitting", "recovering"}:
                    self.update(task["task_id"], state="running", prompt_id=remote_prompt,
                                started_at=current.get("started_at") or now, updated_at=now)
                    return self.get(task["task_id"])
            return current
        with self.db:
            self.db.execute("INSERT INTO jobs(task_id,lease_token,prompt,state,seed,prompt_id,started_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
                (task["task_id"], task["lease_token"], task["prompt"], "running" if remote_prompt else ("queued" if newly_claimed else "recovering"),
                 secrets.randbelow(2**48) if newly_claimed and not remote_prompt else -1,
                 remote_prompt, None if newly_claimed and not remote_prompt else now, now))
        return self.get(task["task_id"])

    def update(self, task_id: str, **values):
        allowed = {"state", "prompt_id", "started_at", "updated_at", "image_file", "error", "next_upload_at", "upload_attempts", "prompt", "lease_token", "seed"}
        if not values or set(values) - allowed:
            raise ValueError("Invalid journal update")
        with self.db:
            self.db.execute("UPDATE jobs SET " + ",".join(k + "=?" for k in values) + " WHERE task_id=?", (*values.values(), task_id))

    def finish(self, task_id: str, state: str, now: float):
        if state not in TERMINAL:
            raise ValueError("Invalid final state")
        self.update(task_id, state=state, prompt=None, lease_token="", updated_at=now)

    def save_image(self, task_id: str, image: bytes) -> str:
        mime = image_mime(image)
        path = self.results / (task_id + (".png" if mime == "image/png" else ".jpg"))
        if not TASK_ID.fullmatch(task_id):
            raise ValueError("Invalid task id")
        temporary = path.with_suffix(path.suffix + ".tmp")
        with temporary.open("wb") as stream:
            stream.write(image)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
        return path.name

    def load_image(self, filename: str) -> bytes:
        path = (self.results / filename).resolve()
        if path.parent != self.results.resolve():
            raise ValueError("Invalid result path")
        with path.open("rb") as stream:
            data = bounded_read(stream, MAX_IMAGE_BYTES)
        image_mime(data)
        return data


class ProcessLock:
    def __init__(self, path: Path):
        self.path = path
        self.stream = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.stream = self.path.open("a+b")
        if self.path.stat().st_size == 0:
            self.stream.write(b"0")
            self.stream.flush()
        self.stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except (OSError, IOError):
            self.stream.close()
            self.stream = None
            raise RuntimeError("Bridge is already running") from None
        return self

    def __exit__(self, *args):
        if self.stream is not None:
            self.stream.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_UN)
            self.stream.close()
            self.stream = None


def retry_seconds(response: HttpResult, now: float) -> int:
    value = response.headers.get("retry-after", "")
    if value.isdigit():
        return max(1, min(86400, int(value)))
    if value:
        try:
            return max(1, min(86400, int(parsedate_to_datetime(value).timestamp() - now)))
        except (ValueError, TypeError, OverflowError):
            pass
    if isinstance(response.payload, dict):
        seconds = response.payload.get("retry_after")
        if isinstance(seconds, int) and not isinstance(seconds, bool) and 0 < seconds <= 86400:
            return seconds
    return 10


class Bridge:
    def __init__(self, config: Config, *, worker=None, comfy=None, journal=None, clock=time.time):
        self.config = config
        self.worker = worker or WorkerClient(config)
        self.comfy = comfy or ComfyClient(config)
        self.journal = journal or Journal(config.state_dir)
        self.clock = clock
        self.last_heartbeat = float("-inf")
        self.active = None
        self.pulse_lock = threading.Lock()
        self.online = False

    def pulse(self) -> bool:
        # The background thread also calls this while uploading/awaiting an API call.
        with self.pulse_lock:
            if not self.comfy.online():
                self.online = False
                return False
            now = self.clock()
            self.online = True
            if now - self.last_heartbeat < HEARTBEAT_SECONDS:
                return True
            payload = {"agent_id": AGENT_ID}
            active = self.active
            if active:
                payload.update({"task_id": active["task_id"], "lease_token": active["lease_token"]})
                if active.get("prompt_id"):
                    payload["comfy_prompt_id"] = active["prompt_id"]
            result = self.worker.json("/bridge/images/heartbeat", payload)
            if not (result.status == 200 and isinstance(result.payload, dict) and result.payload.get("ok")):
                log("worker_heartbeat_rejected", http_status=result.status)
                return False
            if self.last_heartbeat == float("-inf"):
                log("worker_connected")
            self.last_heartbeat = now
            return True

    def tick(self):
        if not self.pulse():
            return
        if self.active is None:
            result = self.worker.json("/bridge/images/claim", {"agent_id": AGENT_ID})
            if result.status != 200 or not isinstance(result.payload, dict) or not result.payload.get("ok"):
                log("claim_unavailable", http_status=result.status)
                return
            task = result.payload.get("task")
            if task is None:
                return
            self.active = self.journal.admit(task, self.clock(), newly_claimed=result.payload.get("newly_claimed") is True)
            if self.active["state"] in TERMINAL:
                self.active = None
                return
        task = self.journal.get(self.active["task_id"])
        self.active = task
        if task["state"] == "queued":
            # Also protect against loss of the local journal: find an existing marker first.
            try:
                existing_prompt = self.comfy.recover(task["task_id"])
            except ValueError:
                self.fail(task, "submission_unknown")
                return
            if existing_prompt:
                self.journal.update(task["task_id"], state="running", prompt_id=existing_prompt,
                                    started_at=self.clock(), seed=-1, updated_at=self.clock())
                return
            if not self.comfy.idle():
                return
            # Commit before POST. A crash/timeout can only lead to lookup, never a second submit.
            self.journal.update(task["task_id"], state="submitting", started_at=self.clock(), updated_at=self.clock())
            task = self.journal.get(task["task_id"])
            self.active = task
            try:
                prompt_id = self.comfy.submit(task)
            except SubmissionRejected:
                self.fail(task, "generation_rejected")
            except Exception as exc:
                log("submission_pending_recovery", task_id=task["task_id"], reason=type(exc).__name__)
            else:
                self.journal.update(task["task_id"], state="running", prompt_id=prompt_id, updated_at=self.clock())
                log("image_generation_started", task_id=task["task_id"], comfy_prompt_id=prompt_id, seed=task["seed"])
            return
        if task["state"] in {"submitting", "recovering"}:
            try:
                prompt_id = self.comfy.recover(task["task_id"])
            except ValueError:
                self.fail(task, "submission_unknown")
                return
            if prompt_id:
                self.journal.update(task["task_id"], state="running", prompt_id=prompt_id, updated_at=self.clock())
                log("submission_recovered", task_id=task["task_id"], comfy_prompt_id=prompt_id)
            elif self.clock() - task["started_at"] >= RECOVERY_SECONDS:
                self.fail(task, "submission_unknown")
            return
        if task["state"] == "running":
            history = self.comfy.history(task["prompt_id"])
            if history:
                status = history.get("status", {})
                if status.get("status_str") == "error":
                    self.fail(task, "generation_failed")
                    return
                if status.get("completed") or status.get("status_str") == "success":
                    if status.get("status_str") != "success":
                        self.fail(task, "generation_failed")
                        return
                    stored_prompt = history.get("prompt", [])
                    source_graph = stored_prompt[2] if len(stored_prompt) >= 3 and isinstance(stored_prompt[2], dict) else {}
                    source_seed = source_graph.get("7", {}).get("inputs", {}).get("seed")
                    if isinstance(source_seed, int) and not isinstance(source_seed, bool) and 0 <= source_seed < 2**48:
                        self.journal.update(task["task_id"], seed=source_seed)
                    try:
                        data = self.comfy.download(task["task_id"], history)
                        filename = self.journal.save_image(task["task_id"], data)
                    except InvalidImage as exc:
                        code = exc.args[0] if exc.args and exc.args[0] in SAFE_ERRORS else "invalid_image"
                        self.fail(task, code)
                    except (ValueError, OSError):
                        self.fail(task, "image_unavailable")
                    else:
                        self.journal.update(task["task_id"], state="upload_pending", image_file=filename, updated_at=self.clock())
                    return
            if self.clock() - task["started_at"] >= GENERATION_SECONDS:
                self.fail(task, "generation_timeout")
            return
        if task["state"] == "upload_pending" and self.clock() >= task["next_upload_at"]:
            self.upload(task)

    def fail(self, task: dict, error: str):
        if error not in SAFE_ERRORS:
            raise ValueError("Invalid failure code")
        self.journal.update(task["task_id"], state="upload_pending", error=error, image_file=None, updated_at=self.clock())
        log("image_task_failed", task_id=task["task_id"], reason=error)

    def upload(self, task: dict):
        try:
            image = self.journal.load_image(task["image_file"]) if task.get("image_file") else None
        except (OSError, ValueError, InvalidImage):
            self.fail(task, "image_unavailable")
            return
        metadata = {"agent_id": AGENT_ID, "task_id": task["task_id"], "lease_token": task["lease_token"],
            "status": "failed" if task.get("error") else "completed"}
        if task["seed"] >= 0:
            metadata["seed"] = task["seed"]
        if task.get("prompt_id"):
            metadata["comfy_prompt_id"] = task["prompt_id"]
        if task.get("error"):
            metadata["error"] = task["error"]
        attempts = task["upload_attempts"] + 1
        delay = min(60, 5 * 2**min(attempts, 4))
        self.journal.update(task["task_id"], upload_attempts=attempts, next_upload_at=self.clock() + delay)
        try:
            response = self.worker.result(task, metadata, image)
        except Exception as exc:
            log("result_upload_pending", task_id=task["task_id"], reason=type(exc).__name__)
            return
        state = response.payload.get("state") if isinstance(response.payload, dict) else None
        if 200 <= response.status < 300 and isinstance(response.payload, dict) and response.payload.get("ok") and state in {"sent", "failed", "delivery_unknown"}:
            self.journal.finish(task["task_id"], state, self.clock())
            self.active = None
            log("image_result_recorded", task_id=task["task_id"], state=state)
        elif response.status == 429:
            self.journal.update(task["task_id"], next_upload_at=self.clock() + retry_seconds(response, self.clock()))
            log("result_rate_limited", task_id=task["task_id"], http_status=429)
        elif response.status == 409:
            self.journal.finish(task["task_id"], "abandoned", self.clock())
            self.active = None
            log("task_lease_rejected", task_id=task["task_id"])
        elif response.status in {400, 413, 415, 422} and image is not None:
            self.fail(task, "upload_rejected")
        elif response.status in {400, 413, 415, 422}:
            self.journal.finish(task["task_id"], "blocked", self.clock())
            self.active = None
            log("result_rejected", task_id=task["task_id"], http_status=response.status)
        else:
            log("result_upload_pending", task_id=task["task_id"], http_status=response.status)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Telegram 本地生图桥接（无入站端口）")
    parser.add_argument("--check-local", action="store_true", help="只检查本地 ComfyUI，不连接 Worker")
    args = parser.parse_args(argv)
    if args.check_local:
        try:
            url = validate_url(os.environ.get("COMFY_URL", "http://127.0.0.1:8189"), local=True)
            result = http_request(url + "/system_stats", None, {}, 3, maximum=65536)
            print("ComfyUI 本地 API 正常。" if result.status == 200 else "ComfyUI 本地 API 不可用。")
            return 0 if result.status == 200 else 3
        except Exception:
            print("ComfyUI 本地 API 不可用。")
            return 3
    try:
        config = Config.from_env()
    except ValueError:
        print("桥接配置无效。请先运行 install.ps1，核对密钥和服务地址。", file=sys.stderr)
        return 2
    stop = threading.Event()
    journal = None
    heartbeat_thread = None
    try:
        with ProcessLock(config.state_dir / "bridge.lock"):
            journal = Journal(config.state_dir)
            bridge = Bridge(config, journal=journal)
            def pulses():
                while not stop.wait(HEARTBEAT_SECONDS):
                    try:
                        bridge.pulse()
                    except Exception as exc:
                        log("heartbeat_unavailable", reason=type(exc).__name__)
            heartbeat_thread = threading.Thread(target=pulses, name="bridge-heartbeat", daemon=True)
            heartbeat_thread.start()
            print("Telegram 本地生图桥接已启动。保持电脑、ComfyUI 和此窗口运行；Ctrl+C 停止。")
            while not stop.is_set():
                try:
                    bridge.tick()
                except KeyboardInterrupt:
                    raise
                except Exception as exc:
                    log("bridge_retry_pending", reason=type(exc).__name__)
                stop.wait(POLL_SECONDS)
    except KeyboardInterrupt:
        print("\n桥接程序已停止。未完成任务保留，下次启动会恢复，不会盲目重新生成。")
        return 0
    except RuntimeError:
        print("桥接程序已经运行，请使用现有窗口。", file=sys.stderr)
        return 4
    finally:
        stop.set()
        if heartbeat_thread:
            heartbeat_thread.join(timeout=12)
        if journal:
            journal.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
