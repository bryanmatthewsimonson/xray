"""Native Messaging entry point for the same jobs as the HTTP companion.

One browser port owns the queues. Only control messages and job snapshots
cross the port. Video bytes stay in the download and upload workers.
"""

import json
import logging
import os
import re
import shutil
import struct
import sys
from pathlib import Path

from fastapi import HTTPException
from pydantic import ValidationError

from . import server

_HEADER = struct.Struct("=I")
_MAX_REQUEST = 1024 * 1024
_CHUNK = 256 * 1024  # ASCII JSON, even escaped again fits the 1 MiB reply limit
_JOB = re.compile(r"/jobs/([0-9a-f-]{36})(/cancel)?")
_UPLOAD = re.compile(r"/media/jobs/([0-9a-f-]{36})/upload")


def dispatch(path: str, body: dict) -> dict:
    if path == "/health":
        return server.health()
    if path in ("/transcribe", "/media/prepare"):
        if not all(shutil.which(tool) for tool in ("ffmpeg", "ffprobe")):
            raise HTTPException(503, "Install ffmpeg and ffprobe, then rerun the companion installer.")
        if path == "/transcribe":
            return server.transcribe(server.TranscribeRequest(**body))
        return server.prepare_media(server.MediaPrepareRequest(**body))
    if match := _JOB.fullmatch(path):
        return (server.cancel_job if match[2] else server.get_job)(match[1])
    if match := _UPLOAD.fullmatch(path):
        return server.upload_media(match[1], server.MediaUploadRequest(**body))
    raise HTTPException(400, "Unknown companion operation.")


def handle(request: dict) -> dict:
    path = request.get("path")
    body = request.get("body", {})
    if not isinstance(path, str) or not isinstance(body, dict):
        return {"ok": False, "status": 400, "error": "Invalid companion request."}
    try:
        return {"ok": True, "body": dispatch(path, body)}
    except HTTPException as exc:
        return {"ok": False, "status": exc.status_code, "error": exc.detail}
    except ValidationError:
        # Validation diagnostics can include credentials from the request.
        return {"ok": False, "status": 422, "error": "Invalid companion request fields."}
    except Exception:
        logging.exception("Companion request failed")
        return {"ok": False, "status": 500, "error": "Companion request failed."}


def serve(reader, writer) -> None:
    while header := reader.read(_HEADER.size):
        if len(header) != _HEADER.size:
            return
        size, = _HEADER.unpack(header)
        if not 0 < size <= _MAX_REQUEST:
            return
        raw = reader.read(size)
        if len(raw) != size:
            return
        try:
            request = json.loads(raw)
        except (ValueError, RecursionError):
            return
        if not isinstance(request, dict) or type(request.get("id")) is not int:
            return
        reply = json.dumps(handle(request), ensure_ascii=True, separators=(",", ":"))
        for offset in range(0, len(reply), _CHUNK):
            chunk = json.dumps({
                "id": request["id"],
                "chunk": reply[offset:offset + _CHUNK],
                "more": offset + _CHUNK < len(reply),
                "active": server.store.active_count(),
            }).encode("ascii")
            writer.write(_HEADER.pack(len(chunk)))
            writer.write(chunk)
            writer.flush()


def main() -> None:
    if sys.platform == "win32":
        import msvcrt

        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    writer = sys.stdout.buffer
    sys.stdout = sys.stderr  # keep incidental diagnostics off the wire
    # GUI browsers often lack the shell's Homebrew / tool directories.
    paths = Path(sys.prefix) / "xray-tools.json"
    if paths.exists():
        dirs = json.loads(paths.read_text(encoding="utf-8"))
        os.environ["PATH"] = os.pathsep.join([*dirs, os.environ.get("PATH", "")])
    server.start_workers()
    try:
        serve(sys.stdin.buffer, writer)
    except BrokenPipeError:
        pass
    finally:
        # Normally the extension disconnects only after all jobs finish.
        # Also release children and staged uploads if the browser goes away.
        for job_id in server.store.active_ids():
            server.cancel_job(job_id)


if __name__ == "__main__":
    main()
