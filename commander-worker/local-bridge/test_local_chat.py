import copy
import json
import tempfile
import subprocess
import unittest
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import bridge
from local_chat import ChatBridge, GpuCoordinator, OllamaClient, MODEL

TASK = {"task_id": "e6f7bd5e-9e59-4e5c-8703-8644c89e241f", "lease_token": "fixture-lease",
        "deadline": 1800000300000, "model": MODEL, "messages": [{"role": "user", "content": "fixture hello"}]}


class FakeWorker:
    def __init__(self):
        self.task = copy.deepcopy(TASK)
        self.newly = True
        self.requests, self.results = [], []
        self.fail_upload = False

    def json(self, path, body):
        self.requests.append((path, copy.deepcopy(body)))
        if path.endswith("heartbeat"):
            return bridge.HttpResult(200, {"ok": True})
        if path.endswith("claim"):
            fresh = self.newly
            self.newly = False
            return bridge.HttpResult(200, {"ok": True, "task": copy.deepcopy(self.task), "newly_claimed": fresh})
        self.results.append(copy.deepcopy(body))
        if self.fail_upload:
            self.fail_upload = False
            raise ConnectionError("fixture lost upload acknowledgement")
        self.task = None
        return bridge.HttpResult(200, {"ok": True, "state": "completed"})


class FakeOllama:
    def __init__(self):
        self.models, self.calls = [], []
        self.unloads = 0

    def online(self):
        return True

    def loaded(self):
        return self.models[:]

    def unload(self):
        self.unloads += 1
        self.models = [name for name in self.models if name != MODEL]
        return MODEL not in self.models

    def chat(self, messages):
        self.calls.append(copy.deepcopy(messages))
        self.models = [MODEL]
        return {"reply": "本地测试回复", "prompt_tokens": 20, "completion_tokens": 10}


class FakeComfy:
    def __init__(self):
        self.busy = False
        self.calls = []
        self.reserved = 0

    def online(self):
        return True

    def idle(self):
        return not self.busy

    def json(self, path, payload=None):
        self.calls.append((path, payload))
        return {"devices": [{"type": "cuda", "vram_total": 8 * 1024**3, "vram_free": 7 * 1024**3, "torch_vram_total": self.reserved}]}


class LocalChatTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.config = bridge.Config("https://fixture.invalid", "http://127.0.0.1:8189", "x" * 64, Path(self.directory.name))
        self.worker, self.ollama, self.comfy = FakeWorker(), FakeOllama(), FakeComfy()
        self.gpu = GpuCoordinator(self.ollama, self.comfy)
        self.agent = self.make_agent()
        self.addCleanup(lambda: self.agent.close())

    def make_agent(self):
        return ChatBridge(self.config, self.worker, self.ollama, self.gpu, clock=lambda: 1800000000)

    def test_chat_waits_for_images_and_comfy_memory_then_releases_ollama(self):
        self.agent.tick({"state": "running"})
        self.assertEqual(self.ollama.calls, [])
        self.assertEqual(self.comfy.calls, [])
        self.comfy.busy = True
        self.agent.tick()
        self.assertEqual(self.ollama.calls, [])
        self.comfy.busy = False
        self.agent.tick()  # Request ComfyUI's between-prompt memory release.
        self.assertEqual(self.comfy.calls[-1][0], "/free")
        self.assertEqual(self.ollama.calls, [])
        self.comfy.reserved = 1024**3
        self.agent.tick()
        self.assertEqual(self.ollama.calls, [])
        self.comfy.reserved = 0
        self.agent.tick()
        self.agent.tick()
        self.assertEqual(len(self.ollama.calls), 1)
        self.assertGreater(self.ollama.unloads, 0)
        self.assertEqual(self.ollama.loaded(), [])
        self.assertTrue(self.gpu.prepare_image())
        self.assertFalse(any(path == "/interrupt" for path, _ in self.comfy.calls))

    def test_manually_loaded_unrelated_models_are_never_forcibly_unloaded(self):
        self.ollama.models = ["qwen3:8b"]
        self.agent.tick()
        self.assertEqual(self.agent.phase, "waiting_other_model")
        self.assertEqual(self.ollama.calls, [])
        self.assertEqual(self.ollama.unloads, 0)
        self.assertFalse(self.gpu.prepare_image())
        self.assertEqual(self.ollama.models, ["qwen3:8b"])

    def test_result_delivery_retries_saved_reply_without_repeating_inference(self):
        self.agent.tick()
        self.worker.fail_upload = True
        with self.assertRaises(ConnectionError):
            self.agent.tick()
        self.agent.tick()
        self.assertEqual(len(self.ollama.calls), 1)
        self.assertEqual(len(self.worker.results), 2)
        self.assertEqual(self.worker.results[0]["reply"], self.worker.results[1]["reply"])
        self.assertIsNone(self.agent.db.execute("SELECT result FROM replies").fetchone()[0])

    def test_restart_during_inference_returns_interrupted_without_regeneration(self):
        self.agent.tick()
        self.agent.save(TASK, "generating")
        self.agent.close()
        self.agent = self.make_agent()
        self.agent.tick()
        self.assertEqual(self.ollama.calls, [])
        self.assertEqual(self.worker.results[-1]["error"], "generation_interrupted")

    def test_missing_journal_for_an_existing_remote_claim_never_regenerates(self):
        self.worker.newly = False
        self.agent.tick()
        self.assertEqual(self.ollama.calls, [])
        self.assertEqual(self.worker.results[-1]["error"], "generation_interrupted")

    def test_cancelled_lease_is_checked_before_spending_gpu_time(self):
        self.agent.tick()
        self.worker.task = None
        self.agent.tick()
        self.assertEqual(self.ollama.calls, [])
        self.assertIsNone(self.agent.active)

    def test_native_ollama_request_is_fixed_local_chat_with_bounded_context_and_keepalive_zero(self):
        requests = []
        def http(url, data, headers, timeout, **kwargs):
            requests.append((url, json.loads(data), headers, timeout))
            return bridge.HttpResult(200, {"model": MODEL, "done": True, "done_reason": "stop",
                "message": {"role": "assistant", "content": "fixture answer"}, "prompt_eval_count": 12, "eval_count": 3})
        client = OllamaClient("http://127.0.0.1:11434", http)
        result = client.chat(TASK["messages"])
        self.assertEqual(result["reply"], "fixture answer")
        self.assertEqual(requests[0][0], "http://127.0.0.1:11434/api/chat")
        self.assertEqual(requests[0][1]["model"], MODEL)
        self.assertEqual(requests[0][1]["keep_alive"], 0)
        self.assertEqual(requests[0][1]["options"]["num_ctx"], 4096)
        self.assertFalse(requests[0][1]["stream"])
        self.assertNotIn("Authorization", requests[0][2])

    def test_incomplete_model_replies_and_tool_calls_are_rejected(self):
        for extra in [{"done": False}, {"model": "paid-cloud"}, {"message": {"content": "x", "tool_calls": [{}]}}]:
            data = {"model": MODEL, "done": True, "done_reason": "stop", "message": {"content": "fixture"}, **extra}
            client = OllamaClient("http://127.0.0.1:11434", lambda *a, **k: bridge.HttpResult(200, data))
            with self.assertRaises(ValueError):
                client.chat(TASK["messages"])

    def test_ollama_endpoint_requires_loopback_and_signatures_cover_chat_paths(self):
        with self.assertRaises(ValueError):
            bridge.Config("https://fixture.invalid", "http://127.0.0.1:8189", "x" * 64,
                          self.config.state_dir, "https://cloud.invalid")
        body = b'{"model":"fixture"}'
        a = bridge.signature_headers("x" * 64, "/bridge/chat/claim", body, 1800000000)
        b = bridge.signature_headers("x" * 64, "/bridge/images/claim", body, 1800000000)
        self.assertNotEqual(a["X-Bridge-Signature"], b["X-Bridge-Signature"])

    def test_launchers_import_from_their_own_directory_under_isolated_python(self):
        for name in ["bridge.py", "local_chat_probe.py"]:
            source = Path(__file__).resolve().parent / name
            code = "import runpy,importlib.util; runpy.run_path(" + repr(str(source)) + ", run_name='import_check'); assert importlib.util.find_spec('local_chat') is not None"
            result = subprocess.run([sys.executable, "-I", "-B", "-c", code], cwd=self.config.state_dir,
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
