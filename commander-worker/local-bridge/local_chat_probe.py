"""Fixed authenticated end-to-end check; no Telegram messages or paid API calls."""
import json
import time
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from bridge import Config, WorkerClient
from local_chat import IDENTITY, MODEL


def main():
    started = time.monotonic()
    try:
        worker = WorkerClient(Config.from_env())
        response = worker.json("/bridge/chat/probe", IDENTITY)
        if response.status != 200 or not isinstance(response.payload, dict) or not response.payload.get("task_id"):
            print(json.dumps({"event": "local_chat_probe", "ok": False, "http_status": response.status}))
            return 1
        task_id = response.payload["task_id"]
        print(json.dumps({"event": "local_chat_probe_queued", "task_id": task_id}), flush=True)
        while time.monotonic() - started < 300:
            result = worker.json("/bridge/chat/probe", {**IDENTITY, "task_id": task_id})
            if result.status != 200 or not isinstance(result.payload, dict):
                raise ConnectionError("Probe result unavailable")
            if result.payload.get("state") in {"completed", "failed", "cancelled"}:
                passed = result.payload.get("state") == "completed" and result.payload.get("reply", "").strip() == "LOCAL_CHAT_OK"
                print(json.dumps({"event": "local_chat_probe", "ok": passed, "state": result.payload.get("state"),
                    "history_check": passed, "model": MODEL, "elapsed_ms": round((time.monotonic() - started) * 1000)}), flush=True)
                return 0 if passed else 1
            time.sleep(2)
        raise TimeoutError("Local chat probe timeout")
    except Exception as cause:
        print(json.dumps({"event": "local_chat_probe", "ok": False, "issue": type(cause).__name__}), flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
