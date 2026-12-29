"""Unit tests for two-phase Blossom media archival (Slice B.1).

Covers:
  - Blossom server URL validation (loopback out of the box, LAN opt-in,
    public https-only, link-local/metadata/credentials always refused)
  - Quality presets (audio/480/720/1080/2160/max) and yt-dlp format selection
  - Faststart lossless remux and fallback without CPU re-encoding
  - Streaming PUT /upload against an in-process loopback mock Blossom server
    with SHA-256 verification and unconditional tmp/<job_id>/ cleanup
  - Credential hygiene: Blossom Authorization header never enters repr,
    snapshot, or spec.json (child env only)
  - Endpoint admission, dedupe, cancel cleanup, TTL expiration, and /health

Run:  python -m unittest discover -s companion/transcriber/tests -t companion/transcriber
"""

import hashlib
import io
import json
import os
import socket
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from unittest import mock

from fastapi import HTTPException

from transcriber import config, media_archive, media_url, server
from transcriber.jobs import Job, JobStore, _now


def _fake_resolver(ips):
    def _resolve(host, port, family=0, socktype=0):
        out = []
        for ip in ips:
            af = socket.AF_INET6 if ":" in ip else socket.AF_INET
            out.append((af, socket.SOCK_STREAM, 6, "", (ip, port)))
        return out
    return _resolve


class BlossomUrlValidation(unittest.TestCase):
    def test_loopback_http_and_https_allowed_out_of_the_box(self):
        self.assertEqual(
            media_url.validate_blossom_url("http://127.0.0.1:3000/"),
            "http://127.0.0.1:3000",
        )
        self.assertEqual(
            media_url.validate_blossom_url("http://localhost:8080/blossom/"),
            "http://localhost:8080/blossom",
        )
        self.assertEqual(
            media_url.validate_blossom_url("https://[::1]:8443"),
            "https://[::1]:8443",
        )

    def test_public_requires_https(self):
        res = _fake_resolver(["93.184.216.34"])
        self.assertEqual(
            media_url.validate_blossom_url("https://blossom.example.com/", resolver=res),
            "https://blossom.example.com",
        )
        with self.assertRaises(ValueError) as ctx:
            media_url.validate_blossom_url("http://blossom.example.com", resolver=res)
        self.assertIn("https://", str(ctx.exception))

    def test_lan_requires_explicit_opt_in(self):
        with self.assertRaises(ValueError) as ctx:
            media_url.validate_blossom_url("http://192.168.1.50:3000", allow_lan=False)
        self.assertIn("TRANSCRIBER_ALLOW_LAN_BLOSSOM", str(ctx.exception))
        self.assertEqual(
            media_url.validate_blossom_url("http://192.168.1.50:3000/", allow_lan=True),
            "http://192.168.1.50:3000",
        )

    def test_metadata_link_local_and_creds_always_refused(self):
        for bad in (
            "http://169.254.169.254/latest",
            "https://[fe80::1]/",
            "https://user:pass@blossom.example.com",
            "ftp://blossom.example.com",
        ):
            with self.assertRaises(ValueError, msg=f"should refuse {bad}"):
                media_url.validate_blossom_url(bad, allow_lan=True)

        # NAT64-wrapped cloud metadata IP
        nat64 = _fake_resolver(["64:ff9b::169.254.169.254"])
        with self.assertRaises(ValueError):
            media_url.validate_blossom_url("https://sneaky.example.com", allow_lan=True, resolver=nat64)


class QualityAndRemux(unittest.TestCase):
    def test_presets_and_defaults(self):
        self.assertEqual(media_archive.normalize_quality(None), "720")
        self.assertEqual(media_archive.normalize_quality(""), "720")
        for q in ("audio", "480", "720", "1080", "2160", "max"):
            self.assertEqual(media_archive.normalize_quality(q.upper()), q)
            fmt = media_archive.yt_dlp_format_for(q)
            self.assertIsInstance(fmt, str)
            self.assertTrue(len(fmt) > 5)
        with self.assertRaises(ValueError):
            media_archive.normalize_quality("9999p")

    def test_remux_faststart_invokes_stream_copy_and_cleans_source(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            src = tmp / "source.mp4"
            src.write_bytes(b"fake-mp4-bytes")

            def fake_run(cmd, **kwargs):
                self.assertIn("-c", cmd)
                self.assertIn("copy", cmd)
                self.assertIn("-movflags", cmd)
                self.assertIn("+faststart", cmd)
                Path(cmd[-1]).write_bytes(b"faststart-mp4-bytes")
                return mock.Mock(returncode=0)

            with mock.patch("shutil.which", return_value="/usr/bin/ffmpeg"), \
                 mock.patch("subprocess.run", side_effect=fake_run):
                dst, faststart = media_archive.remux_faststart(src, tmp, is_audio=False)
            self.assertTrue(faststart)
            self.assertTrue(dst.is_file())
            self.assertFalse(src.exists(), "intermediate source deleted after remux")

    def test_remux_faststart_falls_back_losslessly_on_error(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            src = tmp / "source.webm"
            src.write_bytes(b"vp9-4k-bytes")
            with mock.patch("shutil.which", return_value="/usr/bin/ffmpeg"), \
                 mock.patch("subprocess.run", side_effect=RuntimeError("mux error")):
                dst, faststart = media_archive.remux_faststart(src, tmp, is_audio=False)
            self.assertFalse(faststart)
            self.assertEqual(dst, src)
            self.assertTrue(src.is_file())

    def test_yt_dlp_base_opts_enables_detected_node_runtime_and_ejs_solver(self):
        from transcriber.download import yt_dlp_base_opts

        def fake_which(bin_name):
            return "/opt/homebrew/bin/node" if bin_name == "node" else None

        with mock.patch("shutil.which", side_effect=fake_which):
            opts = yt_dlp_base_opts("https://www.youtube.com/watch?v=abc123DEF45")
        self.assertEqual(opts["color"], "no_color")
        self.assertEqual(opts["js_runtimes"], {"node": {"path": "/opt/homebrew/bin/node"}})
        self.assertIn("ejs:github", opts["remote_components"])


class StreamingBlossomUpload(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self._orig_tmp = config.TMP_DIR
        config.TMP_DIR = Path(self._tmp.name)
        self.addCleanup(lambda: setattr(config, "TMP_DIR", self._orig_tmp))

    def _fake_urlopen(self, *, tamper_sha=False):
        received = {}

        class _FakeResp(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                self.close()

        def fake_open(req, timeout=None):
            received["url"] = req.full_url
            received["method"] = req.get_method()
            received["auth"] = req.get_header("Authorization")
            received["content_type"] = req.get_header("Content-type")
            received["content_length"] = req.get_header("Content-length")
            # Consume the _ProgressFile stream in chunks just like http.client.
            chunks = []
            while True:
                c = req.data.read(8)
                if not c:
                    break
                chunks.append(c)
            body = b"".join(chunks)
            received["body"] = body
            sha = hashlib.sha256(body).hexdigest()
            if tamper_sha:
                sha = "0" * 64
            payload = json.dumps({
                "url": f"http://127.0.0.1:3000/{sha}.mp4",
                "sha256": sha,
                "size": len(body),
                "type": received["content_type"],
            }).encode("utf-8")
            return _FakeResp(payload)

        return fake_open, received

    def test_upload_streams_bytes_verifies_hash_and_cleans_tmp(self):
        fake_open, received = self._fake_urlopen()
        job_id = "11111111-1111-1111-1111-111111111111"
        job_dir = config.TMP_DIR / job_id
        job_dir.mkdir(parents=True)
        payload = b"hello-blossom-faststart-video-bytes"
        media_file = job_dir / "prepared.mp4"
        media_file.write_bytes(payload)
        sha = hashlib.sha256(payload).hexdigest()

        spec = {
            "job_id": job_id,
            "server_url": "http://127.0.0.1:3000",
            "prepared": {
                "sha256": sha,
                "size": len(payload),
                "mime": "video/mp4",
                "ext": "mp4",
                "width": 1280,
                "height": 720,
                "dim": "1280x720",
                "duration": 12.5,
                "quality": "720",
                "faststart": True,
                "file_name": "prepared.mp4",
            },
        }
        events = []
        with mock.patch("urllib.request.urlopen", side_effect=fake_open), \
             mock.patch.dict(os.environ, {"BLOSSOM_AUTH_HEADER": "Nostr ZmFrZS1hdXRo"}):
            result = media_archive.upload_prepared_media(spec, events.append)

        self.assertEqual(received["url"], "http://127.0.0.1:3000/upload")
        self.assertEqual(received["method"], "PUT")
        self.assertEqual(received["auth"], "Nostr ZmFrZS1hdXRo")
        self.assertEqual(received["content_length"], str(len(payload)))
        self.assertEqual(received["body"], payload)
        self.assertEqual(result["sha256"], sha)
        self.assertEqual(result["dim"], "1280x720")
        self.assertTrue(result["faststart"])
        self.assertFalse(job_dir.exists(), "tmp/<job_id>/ cleaned up after upload")

    def test_upload_rejects_mismatched_sha256_and_still_cleans_tmp(self):
        fake_open, _ = self._fake_urlopen(tamper_sha=True)
        job_id = "22222222-2222-2222-2222-222222222222"
        job_dir = config.TMP_DIR / job_id
        job_dir.mkdir(parents=True)
        payload = b"real-video-bytes"
        (job_dir / "prepared.mp4").write_bytes(payload)
        sha = hashlib.sha256(payload).hexdigest()

        spec = {
            "job_id": job_id,
            "server_url": "http://127.0.0.1:3000",
            "prepared": {
                "sha256": sha,
                "size": len(payload),
                "mime": "video/mp4",
                "file_name": "prepared.mp4",
            },
        }
        with mock.patch("urllib.request.urlopen", side_effect=fake_open), \
             mock.patch.dict(os.environ, {"BLOSSOM_AUTH_HEADER": "Nostr ZmFrZS1hdXRo"}):
            with self.assertRaises(RuntimeError) as ctx:
                media_archive.upload_prepared_media(spec, lambda _: None)
        self.assertIn("sha256", str(ctx.exception))
        self.assertFalse(job_dir.exists(), "tmp/<job_id>/ cleaned up even on hash mismatch")


class MediaEndpointsAndHygiene(unittest.TestCase):
    def setUp(self):
        self.enterContext(mock.patch.object(server.providers, "local_available", return_value=True))
        self._real_store = server.store
        server.store = JobStore()
        self.addCleanup(lambda: setattr(server, "store", self._real_store))
        resolve = mock.patch.object(
            server.media_url, "_addresses_are_global", return_value=True)
        self.addCleanup(resolve.stop)
        resolve.start()

    def test_health_advertises_media_archive(self):
        body = server.health()
        self.assertIs(body["media_archive"], True)
        self.assertIn("allow_lan_blossom", body)

    def test_prepare_dedupes_by_media_key_and_quality_but_not_across_transcribe(self):
        t = server.transcribe(server.TranscribeRequest(url="https://www.youtube.com/watch?v=abc123DEF45"))
        m720_a = server.prepare_media(server.MediaPrepareRequest(url="https://www.youtube.com/watch?v=abc123DEF45", quality="720"))
        m720_b = server.prepare_media(server.MediaPrepareRequest(url="https://youtu.be/abc123DEF45", quality="720"))
        m720_tx = server.prepare_media(
            server.MediaPrepareRequest(
                url="https://www.youtube.com/watch?v=abc123DEF45",
                quality="720",
                also_transcribe=True,
                provider="assemblyai",
                api_key="test-key",
            )
        )
        m4k = server.prepare_media(server.MediaPrepareRequest(url="https://www.youtube.com/watch?v=abc123DEF45", quality="2160"))
        self.assertNotEqual(t["job_id"], m720_a["job_id"])
        self.assertEqual(m720_a["job_id"], m720_b["job_id"])
        self.assertNotEqual(m720_a["job_id"], m720_tx["job_id"])
        self.assertNotEqual(m720_a["job_id"], m4k["job_id"])
        tx_snap = server.store.snapshot(server.store.get(m720_tx["job_id"]))
        self.assertIs(tx_snap["also_transcribe"], True)
        self.assertEqual(tx_snap["transcribe_provider"], "assemblyai")

    def test_upload_endpoint_checks_state_and_hides_auth_header(self):
        resp = server.prepare_media(server.MediaPrepareRequest(url="https://www.youtube.com/watch?v=abc123DEF45"))
        job = server.store.get(resp["job_id"])

        # Not yet awaiting_auth -> 409
        with self.assertRaises(HTTPException) as ctx:
            server.upload_media(
                job.job_id,
                server.MediaUploadRequest(
                    server_url="http://127.0.0.1:3000",
                    authorization="Nostr ZHVtbXktYXV0aC1oZWFkZXI=",
                ),
            )
        self.assertEqual(ctx.exception.status_code, 409)

        # Simulate Phase A completing -> awaiting_auth
        server.store.update(
            job,
            status="awaiting_auth",
            prepared={"sha256": "a" * 64, "size": 100, "mime": "video/mp4", "file_name": "prepared.mp4"},
            prepared_at=_now(),
        )
        secret_auth = "Nostr c2VjcmV0LWF1dGgtaGVhZGVy"
        up = server.upload_media(
            job.job_id,
            server.MediaUploadRequest(server_url="http://127.0.0.1:3000/", authorization=secret_auth),
        )
        self.assertEqual(up["status"], "queued")
        self.assertNotIn(secret_auth, repr(job))
        self.assertNotIn(secret_auth, json.dumps(server.store.snapshot(job)))
        env = server._child_env(job)
        self.assertEqual(env["BLOSSOM_AUTH_HEADER"], secret_auth)

    def test_cancel_awaiting_auth_and_ttl_expiry(self):
        with tempfile.TemporaryDirectory() as td:
            orig_tmp = config.TMP_DIR
            config.TMP_DIR = Path(td)
            self.addCleanup(lambda: setattr(config, "TMP_DIR", orig_tmp))

            job = Job(
                job_id="33333333-3333-3333-3333-333333333333",
                url="https://www.youtube.com/watch?v=abc123DEF45",
                media_key="abc123DEF45",
                provider="media",
                kind="media",
                quality="720",
                status="awaiting_auth",
                prepared={"sha256": "b" * 64, "file_name": "prepared.mp4"},
                prepared_at=_now(),
            )
            server.store.add_or_get_active(job)
            job_dir = config.TMP_DIR / job.job_id
            job_dir.mkdir(parents=True)
            (job_dir / "prepared.mp4").write_bytes(b"abc")

            out = server.cancel_job(job.job_id)
            self.assertEqual(out["status"], "cancelled")
            self.assertFalse(job_dir.exists(), "cancel removes prepared tmp dir")

            # Stale TTL sweep
            stale = Job(
                job_id="44444444-4444-4444-4444-444444444444",
                url="https://www.youtube.com/watch?v=xyz987ABC12",
                media_key="xyz987ABC12",
                provider="media",
                kind="media",
                quality="720",
                status="awaiting_auth",
                prepared={"sha256": "c" * 64, "file_name": "prepared.mp4"},
                prepared_at=_now() - timedelta(seconds=3600),
            )
            server.store.add_or_get_active(stale)
            expired = server.store.expire_stale_prepared(1800)
            self.assertEqual(expired, [stale.job_id])
            self.assertEqual(stale.status, "failed")

    def test_health_advertises_media_archive_v2_and_multi_server_upload_targets(self):
        body = server.health()
        self.assertIs(body["media_archive_v2"], True)

        resp = server.prepare_media(
            server.MediaPrepareRequest(
                url="https://www.youtube.com/watch?v=abc123DEF45",
                quality="720",
                also_transcribe=True,
                provider="assemblyai",
                api_key="secret-aai-key",
            )
        )
        job = server.store.get(resp["job_id"])
        self.assertTrue(job.also_transcribe)
        self.assertEqual(job.transcribe_provider, "assemblyai")
        self.assertNotIn("secret-aai-key", repr(job))
        env_prep = server._child_env(job)
        self.assertEqual(env_prep["ASSEMBLYAI_API_KEY"], "secret-aai-key")

        server.store.update(
            job,
            status="awaiting_auth",
            prepared={"sha256": "d" * 64, "size": 200, "mime": "video/mp4", "file_name": "prepared.mp4"},
            prepared_at=_now(),
        )
        with mock.patch("socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 443))]):
            up = server.upload_media(
                job.job_id,
                server.MediaUploadRequest(
                    server_url="http://127.0.0.1:3000",
                    authorization="Nostr cHJpbWFyeS1hdXRo",
                    mirrors=[{"server_url": "https://r2.example.org", "authorization": "Nostr bWlycm9yLWF1dGg="}],
                ),
            )
        self.assertEqual(up["status"], "queued")
        self.assertNotIn("bWlycm9yLWF1dGg=", repr(job))
        env_up = server._child_env(job)
        targets = json.loads(env_up["BLOSSOM_UPLOAD_TARGETS"])
        self.assertEqual(len(targets), 2)
        self.assertEqual(targets[0]["server_url"], "http://127.0.0.1:3000")
        self.assertEqual(targets[1]["server_url"], "https://r2.example.org")

    def test_multi_server_upload_tolerates_mirror_failure_and_preserves_fallbacks(self):
        with tempfile.TemporaryDirectory() as td:
            orig_tmp = config.TMP_DIR
            config.TMP_DIR = Path(td)
            self.addCleanup(lambda: setattr(config, "TMP_DIR", orig_tmp))

            job_id = "55555555-5555-5555-5555-555555555555"
            job_dir = config.TMP_DIR / job_id
            job_dir.mkdir(parents=True)
            payload = b"multi-target-blossom-video"
            (job_dir / "prepared.mp4").write_bytes(payload)
            sha = hashlib.sha256(payload).hexdigest()

            calls = []

            class _FakeResp(io.BytesIO):
                def __enter__(self):
                    return self

                def __exit__(self, *args):
                    self.close()

            def fake_open(req, timeout=None):
                calls.append(req.full_url)
                if "down.example.org" in req.full_url:
                    raise RuntimeError("mirror unreachable")
                while req.data.read(64):
                    pass
                base = req.full_url.rsplit("/upload", 1)[0]
                return _FakeResp(
                    json.dumps({"url": f"{base}/{sha}.mp4", "sha256": sha, "size": len(payload), "type": "video/mp4"}).encode("utf-8")
                )

            targets_env = json.dumps([
                {"server_url": "http://127.0.0.1:3000", "authorization": "Nostr YXV0aDE="},
                {"server_url": "https://r2.example.org", "authorization": "Nostr YXV0aDE="},
                {"server_url": "https://down.example.org", "authorization": "Nostr YXV0aDE="},
            ])
            spec = {
                "job_id": job_id,
                "server_url": "http://127.0.0.1:3000",
                "prepared": {"sha256": sha, "size": len(payload), "mime": "video/mp4", "file_name": "prepared.mp4"},
            }
            with mock.patch("urllib.request.urlopen", side_effect=fake_open), \
                 mock.patch.dict(os.environ, {"BLOSSOM_UPLOAD_TARGETS": targets_env}):
                res = media_archive.upload_prepared_media(spec, lambda _: None)

            self.assertEqual(len(calls), 3)
            self.assertEqual(res["url"], f"http://127.0.0.1:3000/{sha}.mp4")
            self.assertEqual(res["fallbacks"], [f"https://r2.example.org/{sha}.mp4"])
            self.assertEqual(len(res["mirror_errors"]), 1)
            self.assertEqual(res["mirror_errors"][0]["server"], "https://down.example.org")
            self.assertFalse(job_dir.exists())


if __name__ == "__main__":
    unittest.main()
