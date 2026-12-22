import copy
import json
import tempfile
import subprocess
import unittest
from unittest.mock import patch
from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import bridge
from local_chat import (ChatBridge, GpuCoordinator, OllamaClient, MODEL, SYSTEM_PROMPT,
                        WARM_SECONDS, FAST_POLL_SECONDS, IDLE_POLL_SECONDS)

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

    def test_worker_messages_are_accepted_by_python(self):
        root = Path(__file__).resolve().parents[2]
        script = """import {localMessages} from './commander-worker/src/local-chat.mjs';
        console.log(JSON.stringify([1, 200, 1000].map(n => localMessages('继续😀',
          Array.from({length:10}, () => ({user:'问😀'.repeat(n), assistant:'答'.repeat(n)}))))));"""
        cases = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script], cwd=root))
        requests = []
        def http(url, data, headers, timeout, **kwargs):
            requests.append(json.loads(data))
            return bridge.HttpResult(200, {'model':MODEL, 'done':True, 'done_reason':'stop',
                'message':{'content':'ok'}})
        client = OllamaClient('http://127.0.0.1:11434', http)
        self.assertEqual(len(cases[0]), 22)
        for messages in cases:
            self.assertEqual(messages[0]['content'], SYSTEM_PROMPT)
            self.assertEqual(client.chat(messages)['reply'], 'ok')
        from local_chat import MESSAGE_BUDGET, MAX_MESSAGES
        self.assertEqual(MAX_MESSAGES, 22)
        for messages in ([{'role':'user','content':'x'}] * 23,
                         [{'role':'user','content':'x' * MESSAGE_BUDGET}]):
            with self.assertRaises(ValueError):
                client.chat(messages)
        self.assertEqual(len(requests), len(cases))

    def test_warm_configuration_bounds(self):
        from local_chat import _warm_seconds
        for value, expected in [('0',0), ('-1',0), ('1800',1800), ('1801',1800), ('bad',120)]:
            with self.subTest(value=value), patch.dict('os.environ', {'LOCAL_CHAT_KEEP_ALIVE_SECONDS':value}):
                self.assertEqual(_warm_seconds(), expected)

    def test_zero_keepalive_unloads_after_success(self):
        with patch('local_chat.WARM_SECONDS', 0):
            self.agent.tick()
            self.agent.tick()
        self.assertEqual(self.ollama.unloads, 1)
        self.assertEqual(self.ollama.loaded(), [])

    def test_warm_window_expires(self):
        now = [1800000000]
        self.agent.clock = lambda: now[0]
        self.agent.hot_until = now[0] + 120
        self.assertEqual(self.agent.poll_delay(), FAST_POLL_SECONDS)
        now[0] += 120
        self.assertEqual(self.agent.poll_delay(), IDLE_POLL_SECONDS)

    def test_failed_unload_blocks_image(self):
        self.ollama.models = [MODEL]
        self.ollama.unload = lambda: False
        self.gpu.after_chat(warm=False)
        self.assertTrue(self.gpu.chat_started)
        self.assertFalse(self.gpu.prepare_image())

    def test_chat_waits_for_images_and_comfy_memory_then_keeps_model_warm(self):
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
        self.assertEqual(self.ollama.unloads, 0)
        self.assertEqual(self.ollama.loaded(), [MODEL])
        self.assertEqual(self.agent.poll_delay(), FAST_POLL_SECONDS)
        self.assertTrue(self.gpu.prepare_image())
        self.assertEqual(self.ollama.unloads, 1)
        self.assertEqual(self.ollama.loaded(), [])
        self.assertFalse(any(path == "/interrupt" for path, _ in self.comfy.calls))

    def test_second_chat_reuses_warm_model_without_comfy_release_roundtrip(self):
        self.ollama.models = [MODEL]
        self.agent.tick()
        self.assertEqual(len(self.ollama.calls), 1)
        self.assertEqual(self.comfy.calls, [])
        self.assertEqual(self.ollama.unloads, 0)
        self.assertEqual(self.ollama.loaded(), [MODEL])
        second = copy.deepcopy(TASK)
        second["task_id"] = "f6f7bd5e-9e59-4e5c-8703-8644c89e241f"
        self.worker.task = second
        self.worker.newly = True
        self.agent.tick()
        self.assertEqual(len(self.ollama.calls), 2)
        self.assertEqual(self.comfy.calls, [])
        self.assertEqual(self.ollama.unloads, 0)

    def test_poll_delay_accelerates_during_warm_window_and_gpu_wait(self):
        self.assertEqual(self.agent.poll_delay(), IDLE_POLL_SECONDS)
        self.agent.hot_until = 1800000000 + WARM_SECONDS
        self.assertEqual(self.agent.poll_delay(), FAST_POLL_SECONDS)
        self.agent.hot_until = 0.0
        self.gpu.phase = "waiting_gpu"
        self.assertEqual(self.agent.poll_delay(), FAST_POLL_SECONDS)

    def test_failed_generation_still_unloads_before_image_can_start(self):
        def fail(messages):
            self.ollama.models = [MODEL]
            raise TimeoutError()

        self.ollama.chat = fail
        self.agent.tick()  # ComfyUI release round trip.
        self.agent.tick()  # Generation attempt fails.
        self.assertEqual(self.ollama.unloads, 1)
        self.assertEqual(self.ollama.loaded(), [])
        self.assertTrue(self.gpu.prepare_image())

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

    def test_native_ollama_request_is_fixed_local_chat_with_bounded_context_and_warm_keepalive(self):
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
        self.assertEqual(requests[0][1]["keep_alive"], WARM_SECONDS)
        self.assertEqual(requests[0][1]["options"]["num_ctx"], 6144)
        self.assertEqual(requests[0][1]["options"]["temperature"], 0.4)
        self.assertFalse(requests[0][1]["stream"])
        self.assertNotIn("Authorization", requests[0][2])

    def test_local_system_prompt_is_overridden_even_when_worker_sends_its_own(self):
        requests = []
        def http(url, data, headers, timeout, **kwargs):
            requests.append((url, json.loads(data)))
            return bridge.HttpResult(200, {"model": MODEL, "done": True, "done_reason": "stop",
                "message": {"role": "assistant", "content": "fixture answer"}, "prompt_eval_count": 12, "eval_count": 3})
        client = OllamaClient("http://127.0.0.1:11434", http)
        original = [{"role": "system", "content": "旧提示词"}, {"role": "user", "content": "你好"}]
        client.chat(original)
        self.assertEqual(requests[0][1]["messages"][0]["content"], SYSTEM_PROMPT)
        self.assertEqual(requests[0][1]["messages"][1]["content"], "你好")
        self.assertEqual(original[0]["content"], "旧提示词")  # caller's list is not mutated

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
