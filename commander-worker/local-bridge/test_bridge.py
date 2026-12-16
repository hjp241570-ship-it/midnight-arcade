import binascii
import contextlib
import copy
import hashlib
import hmac
import io
import json
import os
import struct
import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent))
import bridge

TASK = "e6f7bd5e-9e59-4e5c-8703-8644c89e241f"
PROMPT = "e5e9cde7-06c4-4b80-badc-a25d978373d0"
TASK_DATA = {"task_id": TASK, "prompt": "雨窗边的一只橘猫", "lease_token": "lease-test-" + "x" * 36, "state": "claimed"}
SECRET = "s" * 64


def png():
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", binascii.crc32(name + data) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\0\xff\0\0")) + chunk(b"IEND", b"")


class FakeClock:
    def __init__(self):
        self.now = 1800000000.0
    def __call__(self):
        return self.now
    def advance(self, seconds):
        self.now += seconds


class FakeWorker:
    def __init__(self):
        self.requests = []
        self.results = []
        self.task = copy.deepcopy(TASK_DATA)
        self.newly_claimed = True
        self.responses = []
    def json(self, path, payload):
        self.requests.append((path, copy.deepcopy(payload)))
        return bridge.HttpResult(200, {"ok": True, "newly_claimed": self.newly_claimed, "task": copy.deepcopy(self.task)} if path.endswith("claim") else {"ok": True})
    def result(self, task, metadata, image):
        self.results.append((copy.deepcopy(metadata), image))
        response = self.responses.pop(0) if self.responses else bridge.HttpResult(200, {"ok": True, "state": "sent" if image else "failed"})
        if isinstance(response, Exception):
            raise response
        if response.status == 200:
            self.task = None
        return response


class FakeComfy:
    def __init__(self):
        self.available = True
        self.busy = False
        self.submits = []
        self.recovery = None
        self.submit_error = None
        self.history_value = None
        self.image = png()
    def online(self):
        return self.available
    def idle(self):
        return not self.busy
    def submit(self, task):
        self.submits.append(copy.deepcopy(task))
        if self.submit_error:
            raise self.submit_error
        return PROMPT
    def recover(self, task_id):
        return self.recovery
    def history(self, prompt_id):
        if prompt_id != PROMPT:
            raise AssertionError("Wrong history selected")
        return self.history_value
    def download(self, task_id, history):
        return self.image
    def success(self):
        self.history_value = {"status": {"completed": True, "status_str": "success"}, "outputs": {"9": {"images": [{"filename": TASK + "_00001_.png", "subfolder": "telegram-draw", "type": "output"}]}}}


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.config = bridge.Config("https://commander.example", "http://127.0.0.1:8189", SECRET, Path(self.temp.name))
        self.worker = FakeWorker()
        self.comfy = FakeComfy()
        self.clock = FakeClock()
        self.journal = bridge.Journal(self.config.state_dir)
        self.addCleanup(lambda: self.journal.close())
        self.agent = bridge.Bridge(self.config, worker=self.worker, comfy=self.comfy, journal=self.journal, clock=self.clock)
        self.output = io.StringIO()
        self.captured = contextlib.redirect_stdout(self.output)
        self.captured.__enter__()
        self.addCleanup(lambda: self.captured.__exit__(None, None, None))

    def test_missing_local_journal_uses_worker_prompt_id_and_never_submits(self):
        self.worker.task["comfy_prompt_id"] = PROMPT
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "running")
        self.assertEqual(self.journal.get(TASK)["prompt_id"], PROMPT)
        self.assertFalse(self.comfy.submits)

    def test_missing_journal_recovers_comfy_marker_before_first_post(self):
        self.comfy.recovery = PROMPT
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "running")
        self.assertFalse(self.comfy.submits)

    def test_success_restores_seed_from_comfy_history(self):
        self.worker.task["comfy_prompt_id"] = PROMPT
        self.agent.tick()
        self.comfy.success()
        self.comfy.history_value["prompt"] = [0, PROMPT, {"7": {"inputs": {"seed": 7654321}}}]
        self.agent.tick()
        self.agent.tick()
        self.assertEqual(self.worker.results[0][0]["seed"], 7654321)
        self.assertFalse(self.comfy.submits)

    def test_missing_artifact_is_reported_without_regeneration(self):
        self.agent.tick()
        filename = self.journal.save_image(TASK, png())
        self.journal.update(TASK, state="upload_pending", image_file=filename)
        image = self.journal.results / filename
        image.unlink()
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["error"], "image_unavailable")
        self.agent.tick()
        self.assertEqual(self.worker.results[0][0]["status"], "failed")
        self.assertEqual(len(self.comfy.submits), 1)

    def test_invalid_image_status_pair_is_rejected_locally(self):
        for metadata, image in [({"task_id": TASK, "status": "completed"}, None), ({"task_id": TASK, "status": "failed"}, png())]:
            with self.assertRaises(ValueError):
                bridge.result_multipart(TASK, metadata, image)

    def test_recovered_cloud_claim_without_local_journal_never_submits_blindly(self):
        self.worker.newly_claimed = False
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "recovering")
        self.assertFalse(self.comfy.submits)
        self.clock.advance(bridge.RECOVERY_SECONDS + 1)
        self.agent.tick()
        self.agent.tick()
        self.assertEqual(self.worker.results[0][0]["error"], "submission_unknown")
        self.assertFalse(self.comfy.submits)

    def test_recovered_claim_marker_is_used_without_a_new_submission(self):
        self.worker.newly_claimed = False
        self.comfy.recovery = PROMPT
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "running")
        self.assertFalse(self.comfy.submits)

    def test_local_queued_proof_allows_first_submission_after_restart(self):
        self.journal.admit(TASK_DATA, self.clock(), newly_claimed=True)
        self.worker.newly_claimed = False
        self.agent.tick()
        self.assertEqual(len(self.comfy.submits), 1)
        self.assertEqual(self.journal.get(TASK)["state"], "running")

    def test_worker_json_uses_explicit_user_agent_without_losing_signed_headers(self):
        class Response(io.BytesIO):
            status = 200
            headers = {"Content-Type": "application/json"}
        client = bridge.WorkerClient(self.config)
        response = Response(b'{"ok":true}')
        with patch.object(bridge.urllib.request, "build_opener") as make_opener:
            make_opener.return_value.open.return_value = response
            result = client.json("/bridge/images/heartbeat", {"agent_id": bridge.AGENT_ID})
            request = make_opener.return_value.open.call_args.args[0]
        headers = {key.lower(): value for key, value in request.header_items()}
        self.assertEqual(headers["user-agent"], "commander-local-image-bridge/1.0")
        self.assertEqual(headers["content-type"], "application/json")
        self.assertEqual(json.loads(request.data), {"agent_id": bridge.AGENT_ID})
        timestamp = headers["x-bridge-timestamp"]
        expected = hmac.new(SECRET.encode(), (timestamp + "./bridge/images/heartbeat.").encode() + request.data, hashlib.sha256).hexdigest()
        self.assertEqual(headers["x-bridge-signature"], "sha256=" + expected)
        self.assertEqual(result.status, 200)
        self.assertEqual(result.payload, {"ok": True})

    def test_multipart_upload_keeps_content_type_hmac_and_user_agent_on_cloudflare_rejection(self):
        class Response(io.BytesIO):
            status = 403
            headers = {"Content-Type": "text/plain"}
        client = bridge.WorkerClient(self.config)
        metadata = {"agent_id": bridge.AGENT_ID, "task_id": TASK, "lease_token": TASK_DATA["lease_token"], "status": "completed", "seed": 123}
        expected_body, expected_type = bridge.result_multipart(TASK, metadata, png())
        with patch.object(bridge.urllib.request, "build_opener") as make_opener:
            make_opener.return_value.open.return_value = Response(b"error code: 1010")
            result = client.result(TASK_DATA, metadata, png())
            request = make_opener.return_value.open.call_args.args[0]
        headers = {key.lower(): value for key, value in request.header_items()}
        self.assertEqual(headers["user-agent"], "commander-local-image-bridge/1.0")
        self.assertEqual(headers["content-type"], expected_type)
        self.assertEqual(request.data, expected_body)
        timestamp = headers["x-bridge-timestamp"]
        expected = hmac.new(SECRET.encode(), (timestamp + "./bridge/images/result.").encode() + expected_body, hashlib.sha256).hexdigest()
        self.assertEqual(headers["x-bridge-signature"], "sha256=" + expected)
        self.assertEqual(result.status, 403)
        self.assertEqual(result.payload, {})
        self.assertNotIn("error code: 1010", self.output.getvalue())

    def test_heartbeat_http_rejection_logs_status_without_sensitive_response_then_connects_once(self):
        self.agent.active = {**TASK_DATA, "prompt_id": PROMPT}
        reflected = {"ok": False, "error": SECRET + TASK_DATA["lease_token"] + TASK_DATA["prompt"]}
        with patch.object(self.worker, "json", return_value=bridge.HttpResult(403, reflected, {"x-sensitive": SECRET})):
            self.assertFalse(self.agent.pulse())
        events = [json.loads(line) for line in self.output.getvalue().splitlines()]
        rejection = events[-1]
        self.assertEqual(rejection["event"], "worker_heartbeat_rejected")
        self.assertEqual(rejection["http_status"], 403)
        self.assertEqual(set(rejection), {"time", "event", "http_status"})
        for sensitive in (SECRET, TASK_DATA["lease_token"], TASK_DATA["prompt"], "x-sensitive"):
            self.assertNotIn(sensitive, self.output.getvalue())
        self.assertNotIn("worker_connected", self.output.getvalue())
        self.clock.advance(bridge.POLL_SECONDS)
        with patch.object(self.worker, "json", return_value=bridge.HttpResult(200, {"ok": True})) as accepted:
            self.assertTrue(self.agent.pulse())
            self.clock.advance(bridge.HEARTBEAT_SECONDS)
            self.assertTrue(self.agent.pulse())
            self.assertEqual(accepted.call_count, 2)
        events = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertEqual(sum(event["event"] == "worker_connected" for event in events), 1)
        self.assertEqual(sum(event["event"] == "worker_heartbeat_rejected" for event in events), 1)

    def test_signature_covers_exact_unicode_body_path_and_timestamp(self):
        body = '{"prompt":"一只猫"}'.encode()
        headers = bridge.signature_headers(SECRET, "/bridge/images/claim", body, 1800000000)
        expected = hmac.new(SECRET.encode(), b"1800000000./bridge/images/claim." + body, hashlib.sha256).hexdigest()
        self.assertEqual(headers["X-Bridge-Signature"], "sha256=" + expected)
        changed = bridge.signature_headers(SECRET, "/bridge/images/heartbeat", body, 1800000000)
        self.assertNotEqual(headers, changed)
        self.assertNotIn(SECRET, repr(self.config))

    def test_unsafe_origins_rejected_before_secret_can_be_sent(self):
        workers = ["http://example.com", "https://user:password@example.com", "https://example.com/path", "https://example.com?key=value", "https://example.com/#x", "https://example.com\\@evil.example", "https://example.com:0", "https://example.com\n"]
        for url in workers:
            with self.subTest(url=url), self.assertRaises(ValueError):
                bridge.Config(url, "http://127.0.0.1:8189", SECRET, self.config.state_dir)
        for url in ["http://0.0.0.0:8189", "http://192.168.1.1:8189", "http://127.0.0.1.evil.example", "https://127.0.0.1", "http://user@localhost"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                bridge.validate_url(url, local=True)
        self.assertEqual(bridge.validate_url("http://[::1]:8189/", local=True), "http://[::1]:8189")

    def test_redirect_handler_never_creates_a_followup_request(self):
        self.assertIsNone(bridge.NoRedirect().redirect_request(None, None, 307, "redirect", {}, "https://evil.example"))

    def test_workflow_input_cannot_change_models_dimensions_or_output_path(self):
        graph = bridge.build_workflow(TASK, "一个纸鹤", 12)
        second = bridge.build_workflow(TASK, "一棵树", 13)
        graph["4"]["inputs"]["text"] = second["4"]["inputs"]["text"]
        graph["7"]["inputs"]["seed"] = second["7"]["inputs"]["seed"]
        self.assertEqual(graph, second)
        self.assertEqual(graph["1"]["inputs"]["unet_name"], bridge.MODEL_FILE)
        self.assertEqual(graph["6"]["inputs"], {"width": 1024, "height": 1024, "batch_size": 1})
        self.assertEqual(graph["9"]["inputs"]["filename_prefix"], "telegram-draw/" + TASK)
        with self.assertRaises(ValueError):
            bridge.build_workflow("../../file", "猫", 12)

    def test_preview_uses_smaller_fixed_canvas_and_rejects_unknown_modes(self):
        graph = bridge.build_workflow(TASK, "一只猫", 12, "preview")
        self.assertEqual(graph["6"]["inputs"], {"width": 768, "height": 768, "batch_size": 1})
        with self.assertRaises(ValueError):
            bridge.build_workflow(TASK, "一只猫", 12, "custom")

    def test_active_polling_is_faster_than_idle_polling(self):
        self.worker.task = None
        self.agent.tick()
        self.assertEqual(self.agent.poll_delay(), bridge.POLL_SECONDS)
        self.worker.task = copy.deepcopy(TASK_DATA)
        self.agent.tick()
        self.assertEqual(self.agent.poll_delay(), bridge.ACTIVE_POLL_SECONDS)

    def test_stage_monitor_matches_prompt_and_collects_safe_phase_timings(self):
        clock = FakeClock()
        monitor = bridge.StageMonitor("http://127.0.0.1:8189", TASK, clock=clock)
        monitor.observe({"type": "executing", "data": {"prompt_id": PROMPT, "node": "4"}})
        monitor.bind(PROMPT)
        clock.advance(7)
        monitor.observe({"type": "executing", "data": {"prompt_id": PROMPT, "node": "7"}})
        clock.advance(2)
        monitor.observe({"type": "progress", "data": {"prompt_id": PROMPT, "value": 3, "max": 8}})
        self.assertEqual(monitor.snapshot()["phase"], "sampling")
        self.assertEqual(monitor.snapshot()["progress"], (3, 8))
        clock.advance(2)
        monitor.observe({"type": "executing", "data": {"prompt_id": PROMPT, "node": "8"}})
        clock.advance(2)
        monitor.observe({"type": "executing", "data": {"prompt_id": PROMPT, "node": "9"}})
        clock.advance(1)
        monitor.observe({"type": "execution_success", "data": {"prompt_id": PROMPT}})
        timings = monitor.snapshot()["timings"]
        self.assertEqual(timings, {"encode_ms": 7000, "sample_ms": 4000, "decode_ms": 2000, "save_ms": 1000})
        monitor.observe({"type": "executing", "data": {"prompt_id": "11111111-1111-1111-1111-111111111111", "node": "7"}})
        self.assertEqual(monitor.snapshot()["timings"], timings)
        monitor.close()

    def test_idle_and_active_poll_delay_follow_saved_retry_time(self):
        self.agent.active = {"task_id": TASK}
        self.journal.admit({**TASK_DATA, "mode": "standard"}, self.clock(), newly_claimed=True)
        self.assertEqual(self.agent.poll_delay(), bridge.ACTIVE_POLL_SECONDS)
        row = self.journal.get(TASK)
        self.journal.update(TASK, state="upload_pending", next_upload_at=self.clock() + 20)
        self.agent.active = self.journal.get(TASK)
        self.assertEqual(self.agent.poll_delay(), bridge.POLL_SECONDS)

    def test_comfy_submission_contains_recovery_marker(self):
        client = bridge.ComfyClient(self.config)
        with patch.object(client, "json", return_value={"prompt_id": PROMPT}) as call:
            task = {**TASK_DATA, "seed": 14}
            self.assertEqual(client.submit(task), PROMPT)
            self.assertEqual(call.call_args.args[1]["extra_data"], {"local_image_task_id": TASK})
            self.assertEqual(call.call_args.args[1]["prompt"]["4"]["inputs"]["text"], task["prompt"])

    def test_offline_comfy_does_not_heartbeat_claim_or_submit(self):
        self.comfy.available = False
        self.agent.tick()
        self.assertEqual(self.worker.requests, [])
        self.assertEqual(self.comfy.submits, [])

    def test_heartbeat_interval_and_offline_transition(self):
        self.worker.task = None
        self.agent.tick()
        self.clock.advance(10)
        self.agent.tick()
        pulses = lambda: [p for p in self.worker.requests if p[0].endswith("heartbeat")]
        self.assertEqual(len(pulses()), 1)
        self.clock.advance(10)
        self.agent.tick()
        self.assertEqual(len(pulses()), 2)
        self.comfy.available = False
        self.clock.advance(20)
        self.agent.tick()
        self.assertEqual(len(pulses()), 2)

    def test_busy_comfy_keeps_claim_without_submitting(self):
        self.comfy.busy = True
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "queued")
        self.assertFalse(self.comfy.submits)
        self.clock.advance(20)
        self.agent.tick()
        self.assertTrue(any(p.get("task_id") == TASK for _, p in self.worker.requests))

    def test_restart_reuses_persisted_prompt_id_without_second_submit(self):
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["prompt_id"], PROMPT)
        replacement = bridge.Bridge(self.config, worker=self.worker, comfy=self.comfy, journal=self.journal, clock=self.clock)
        replacement.tick()
        self.assertEqual(len(self.comfy.submits), 1)
        self.assertEqual(replacement.active["prompt_id"], PROMPT)

    def test_ambiguous_submission_looks_up_marker_instead_of_posting_again(self):
        self.comfy.submit_error = TimeoutError("not logged")
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "submitting")
        self.comfy.recovery = PROMPT
        replacement = bridge.Bridge(self.config, worker=self.worker, comfy=self.comfy, journal=self.journal, clock=self.clock)
        replacement.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "running")
        self.assertEqual(len(self.comfy.submits), 1)

    def test_unresolved_submission_reports_failure_without_regeneration(self):
        self.comfy.submit_error = TimeoutError("secret error message")
        self.agent.tick()
        self.clock.advance(bridge.RECOVERY_SECONDS + 1)
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["error"], "submission_unknown")
        self.agent.tick()
        self.assertEqual(len(self.comfy.submits), 1)
        self.assertEqual(self.worker.results[0][0]["status"], "failed")
        self.assertEqual(self.worker.results[0][0]["error"], "submission_unknown")
        self.assertIsNone(self.worker.results[0][1])
        self.assertNotIn("secret error message", self.output.getvalue())
        self.assertNotIn(TASK_DATA["prompt"], self.output.getvalue())

    def test_recovery_reads_own_queue_marker_and_recent_history_only(self):
        client = bridge.ComfyClient(self.config)
        queue = {"queue_running": [[1, PROMPT, {}, {"local_image_task_id": TASK}]], "queue_pending": []}
        history = {PROMPT: {"prompt": [1, PROMPT, {}, {"local_image_task_id": TASK}]}, "unrelated": {"prompt": [0, "unrelated", {}, {}]}}
        with patch.object(client, "json", side_effect=[queue, history]) as call:
            self.assertEqual(client.recover(TASK), PROMPT)
            self.assertEqual(call.call_args_list[1].args[0], "/history?max_items=100")

    def test_multiple_recovery_matches_are_not_guessed(self):
        client = bridge.ComfyClient(self.config)
        second = "22852598-48da-445b-8578-c5ce8722fb56"
        queue = {"queue_running": [[1, PROMPT, {}, {"local_image_task_id": TASK}]], "queue_pending": [[2, second, {}, {"local_image_task_id": TASK}]]}
        with patch.object(client, "json", side_effect=[queue, {}]), self.assertRaises(ValueError):
            client.recover(TASK)

    def test_success_retains_image_and_terminal_state_prevents_duplicate_generation(self):
        self.agent.tick()
        self.comfy.success()
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "sent")
        row = self.journal.get(TASK)
        self.assertEqual(row["state"], "sent")
        self.assertIsNone(row["prompt"])
        self.assertEqual(row["lease_token"], "")
        self.assertTrue((self.journal.results / row["image_file"]).is_file())
        self.worker.task = copy.deepcopy(TASK_DATA)
        self.agent.tick()
        self.assertEqual(len(self.comfy.submits), 1)
        self.assertEqual(len(self.worker.results), 1)

    def test_upload_rate_limit_waits_retry_after_without_regeneration(self):
        self.agent.tick()
        self.comfy.success()
        self.worker.responses = [bridge.HttpResult(429, {}, {"retry-after": "74"}), bridge.HttpResult(200, {"ok": True, "state": "sent"})]
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["next_upload_at"], self.clock() + 74)
        self.clock.advance(73)
        self.agent.tick()
        self.assertEqual(len(self.worker.results), 1)
        self.clock.advance(1)
        self.agent.tick()
        self.assertEqual(len(self.worker.results), 2)
        self.assertEqual(len(self.comfy.submits), 1)

    def test_upload_timeout_retries_same_result_and_unknown_is_terminal(self):
        self.agent.tick()
        self.comfy.success()
        self.worker.responses = [TimeoutError("ignored"), bridge.HttpResult(200, {"ok": True, "state": "delivery_unknown"})]
        self.agent.tick()
        self.clock.advance(20)
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "delivery_unknown")
        self.assertEqual(self.worker.results[0], self.worker.results[1])
        self.assertEqual(len(self.comfy.submits), 1)
        self.assertNotIn("image_delivered", self.output.getvalue())

    def test_failure_result_is_signed_multipart_without_an_image_or_fail_route(self):
        task = self.journal.admit(TASK_DATA, self.clock())
        metadata = {"agent_id": bridge.AGENT_ID, "task_id": TASK, "lease_token": task["lease_token"], "status": "failed", "error": "generation_failed"}
        worker = bridge.WorkerClient(self.config)
        with patch.object(worker, "send", return_value=bridge.HttpResult(200, {"ok": True, "state": "failed"})) as call:
            worker.result(task, metadata, None)
            path, body, content_type = call.call_args.args
            self.assertEqual(path, "/bridge/images/result")
            self.assertIn(b'name="metadata"', body)
            self.assertNotIn(b'name="image"', body)
            self.assertIn(b'"status":"failed"', body)
            self.assertTrue(content_type.startswith("multipart/form-data; boundary="))
            self.assertEqual(bridge.result_multipart(TASK, metadata, None)[0], body)

    def test_worker_lease_rejection_does_not_regenerate(self):
        self.agent.tick()
        self.comfy.success()
        self.worker.responses = [bridge.HttpResult(409, {"ok": False})]
        self.agent.tick()
        self.assertEqual(self.journal.get(TASK)["state"], "abandoned")
        self.agent.tick()
        self.assertEqual(len(self.comfy.submits), 1)

    def test_timed_out_generation_reports_failure_without_interrupting_comfy(self):
        self.agent.tick()
        self.clock.advance(bridge.GENERATION_SECONDS + 1)
        self.agent.tick()
        self.agent.tick()
        self.assertEqual(self.worker.results[0][0]["error"], "generation_timeout")
        self.assertEqual(len(self.comfy.submits), 1)

    def test_download_rejects_other_tasks_and_path_traversal(self):
        client = bridge.ComfyClient(self.config)
        for filename, subfolder, kind in [("../private.png", "telegram-draw", "output"), (TASK + "_00001_.png", "private", "output"), (TASK + "_00001_.png", "telegram-draw", "input")]:
            history = {"outputs": {"9": {"images": [{"filename": filename, "subfolder": subfolder, "type": kind}]}}}
            with self.subTest(filename=filename, subfolder=subfolder), patch.object(bridge, "http_request") as call, self.assertRaises(bridge.InvalidImage):
                client.download(TASK, history)
            call.assert_not_called()
        with self.assertRaises(ValueError):
            self.journal.load_image("../tasks.sqlite3")

    def test_oversized_or_non_image_payload_is_rejected(self):
        with self.assertRaises(bridge.InvalidImage):
            bridge.image_mime(b"not an image")
        with self.assertRaises(bridge.InvalidImage):
            bridge.image_mime(b"x" * (bridge.MAX_IMAGE_BYTES + 1))

    def test_two_instances_cannot_acquire_same_lock_and_release_allows_restart(self):
        path = self.config.state_dir / "bridge.lock"
        with bridge.ProcessLock(path):
            with self.assertRaises(RuntimeError):
                with bridge.ProcessLock(path):
                    self.fail("Second process acquired the lock")
        with bridge.ProcessLock(path):
            pass

    def test_journal_is_reopened_and_rejects_changed_task_lease(self):
        task = self.journal.admit(TASK_DATA, self.clock())
        self.journal.update(TASK, state="running", prompt_id=PROMPT, started_at=self.clock())
        self.journal.close()
        self.journal = bridge.Journal(self.config.state_dir)
        restored = self.journal.admit(TASK_DATA, self.clock())
        self.assertEqual(restored["seed"], task["seed"])
        self.assertEqual(restored["prompt_id"], PROMPT)
        with self.assertRaises(ValueError):
            self.journal.admit({**TASK_DATA, "lease_token": "another-lease-token"}, self.clock())


if __name__ == "__main__":
    unittest.main(verbosity=2)
