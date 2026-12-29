"""Exercise the browser wire format, job admission, and per-user registration."""

import io
import json
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest
from unittest import mock

import install
from transcriber import native, server
from transcriber.jobs import JobStore


def frame(message):
    payload = json.dumps(message).encode("utf-8")
    return struct.pack("=I", len(payload)) + payload


def exchange(data):
    output = io.BytesIO()
    native.serve(io.BytesIO(data), output)
    output.seek(0)
    messages = []
    while header := output.read(4):
        size, = struct.unpack("=I", header)
        assert size < 1024 ** 2
        messages.append(json.loads(output.read(size)))
    return messages


class NativeCompanion(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(server, "store", JobStore()))
        self.enterContext(mock.patch.object(server.providers, "local_available", return_value=False))
        self.enterContext(mock.patch.object(server.media_url, "_addresses_are_global", return_value=True))
        self.enterContext(mock.patch.object(server.config, "PROVIDER", "local"))
        self.enterContext(mock.patch.object(native.shutil, "which", return_value="/bin/tool"))
        self.media = self.enterContext(mock.patch.object(server, "_media_queue"))
        self.cloud = self.enterContext(mock.patch.object(server, "_cloud_queue"))
        self.url = "https://www.youtube.com/watch?v=abc123DEF45"

    def request(self, path, **body):
        message, = exchange(frame({"id": 10, "path": path, "body": body}))
        self.assertEqual(message["id"], 10)
        self.assertFalse(message["more"])
        self.assertEqual(message["active"], server.store.active_count())
        return json.loads(message["chunk"])

    def test_base_accepts_archiving_and_cloud_but_declines_local_before_download(self):
        h = self.request("/health")["body"]
        self.assertFalse(h["local_available"])
        self.assertTrue(h["media_archive_v2"])
        for op in ("/transcribe", "/media/prepare"):
            reply = self.request(op, url=self.url, also_transcribe=True)
            self.assertFalse(reply["ok"])
            self.assertIn("--local", reply["error"])
        self.assertEqual(server.store.active_count(), 0)
        job = self.request("/media/prepare", url=self.url, quality="max")["body"]["job_id"]
        self.media.put.assert_called_once_with(job)
        self.assertFalse(server.store.get(job).also_transcribe)
        cloud = dict(url=self.url, provider="deepgram", api_key="private-test-key")
        tx = self.request("/transcribe", **cloud)["body"]["job_id"]
        self.cloud.put.assert_called_once_with(tx)
        combined = self.request("/media/prepare", also_transcribe=True, **cloud)["body"]["job_id"]
        self.media.put.assert_called_with(combined)
        self.assertEqual(server.store.active_count(), 3)
        for job_id in (job, tx, combined):
            status = self.request("/jobs/" + job_id)
            self.assertNotIn(cloud["api_key"], str(status))
            self.assertEqual(status["body"]["status"], "queued")
            self.assertTrue(self.request(f"/jobs/{job_id}/cancel")["ok"])
        self.assertEqual(server.store.active_count(), 0)

    def test_local_jobs_use_serialized_queue_with_extra(self):
        with mock.patch.object(server.providers, "local_available", return_value=True), \
             mock.patch.object(server, "_local_queue") as local:
            self.assertTrue(self.request("/health")["body"]["local_available"])
            for op in ("/transcribe", "/media/prepare"):
                job = self.request(op, url=self.url, provider="local", also_transcribe=True)["body"]["job_id"]
                local.put.assert_called_with(job)
        self.assertEqual(local.put.call_count, 2)

    def test_staged_upload_stays_active_and_auth_is_private(self):
        job_id = self.request("/media/prepare", url=self.url)["body"]["job_id"]
        job = server.store.get(job_id)
        server.store.update(job, status="awaiting_auth", prepared={"sha256": "d" * 64})
        self.assertEqual(self.request("/health")["body"]["queue_depth"], 1)
        auth = "Nostr dGVzdC1vbmx5"
        response = self.request(f"/media/jobs/{job_id}/upload",
                                server_url="http://127.0.0.1:3000", authorization=auth)
        self.assertEqual(response["body"]["status"], "queued")
        self.assertEqual(job.auth_header, auth)
        self.assertNotIn(auth, str(self.request(f"/jobs/{job_id}")))

    def test_rejects_bad_operations_fields_and_private_urls(self):
        for path, body in (("/transcribe", {"url": 42}), ("/jobs/../../etc", {}),
                           ("/media/prepare", {"url": "file:///foo"})):
            result = self.request(path, api_key="sensitive", **body)
            self.assertFalse(result["ok"])
            self.assertNotIn("sensitive", str(result))
        self.assertEqual(server.store.active_count(), 0)
        for wire in (b"xx", struct.pack("=I", 2**31), frame({}), frame({"id": 1})[:-1]):
            self.assertEqual(exchange(wire), [])

    def test_long_unicode_transcript_and_multiple_frames(self):
        transcript = {"text": '📖 "å"\n' * 90000}
        with mock.patch.object(server, "health", return_value=transcript):
            replies = exchange(frame({"id": 3, "path": "/health"}) + frame({"id": 4, "path": "/bad"}))
        self.assertGreater(len(replies), 2)
        self.assertTrue(all(item["id"] == 3 and item["more"] for item in replies[:-2]))
        self.assertFalse(replies[-2]["more"])
        self.assertEqual(replies[-1]["id"], 4)
        self.assertEqual(json.loads("".join(r["chunk"] for r in replies[:-1]))["body"], transcript)

    def test_startup_skips_gpu_probe_and_http(self):
        with mock.patch.object(server.config, "ensure_dirs"), \
             mock.patch.object(server.threading, "Thread") as threads, \
             mock.patch.object(server.uvicorn, "run") as http:
            server.start_workers()
            names = [c.kwargs["name"] for c in threads.call_args_list]
            self.assertIn("job-media-0", names)
            self.assertIn("job-cloud-0", names)
            self.assertNotIn("job-local", names)
            self.assertNotIn("device-probe", names)
            http.assert_not_called()


class Install(unittest.TestCase):
    def test_exact_browser_allowlists(self):
        host = Path("/example host/companion")
        origin = "abcd" * 8
        chromium = install.manifest("chrome", host, origin)
        self.assertEqual(chromium["allowed_origins"], [f"chrome-extension://{origin}/"])
        self.assertNotIn("allowed_extensions", chromium)
        with self.assertRaises(ValueError):
            install.manifest("chrome", host, "*")
        firefox = install.manifest("firefox", host, None)
        self.assertEqual(firefox["allowed_extensions"], ["xray@nostr-article-capture"])
        self.assertNotIn("allowed_origins", firefox)

    def test_optional_extra_preserved_on_update_without_capturing_secrets(self):
        with TemporaryDirectory() as tmp, mock.patch.object(install.subprocess, "run") as run, \
             mock.patch.object(install.shutil, "which", return_value="/tools/ffmpeg"):
            root = Path(tmp)
            for local, expected in ((False, False), (True, True), (False, True)):
                install.install_env(root, local)
                self.assertEqual("--extra" in run.call_args.args[0], expected)
            self.assertEqual(json.loads((root / "xray-tools.json").read_text()), [str(Path("/tools").absolute())])
