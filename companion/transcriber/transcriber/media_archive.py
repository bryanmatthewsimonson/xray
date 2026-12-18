"""Two-phase Blossom media archival (worker child only for heavy ops).

Phase A — ``prepare_media(spec, emit)``:
  1. Download video/audio via ``yt-dlp`` at the requested quality preset
     (``audio``, ``480``, ``720`` [default], ``1080``, ``2160``, ``max``).
  2. Remux losslessly with ``ffmpeg -c copy -movflags +faststart`` so the
     resulting MP4 supports instant HTTP Range-request seeking (for future
     RAG clip slicing).  On ``2160``/``max`` (or incompatible audio/VP9/AV1
     containers), falls back to the lossless downloaded container rather
     than triggering a slow CPU re-encode.
  3. Probe dimensions, codecs, and duration via ``ffprobe`` and compute
     the streaming SHA-256 hash.
  4. Leave the single prepared file in ``tmp/<job_id>/`` and return its
     metadata so the extension can run ``HEAD /<sha256>``, confirm byte
     size with the user, and sign a single-hash BUD-02 ``kind: 24242``
     authorization event.

Phase B — ``upload_prepared_media(spec, emit)``:
  1. Read the one-time ``Authorization: Nostr <b64>`` header strictly
     from the child process environment (``BLOSSOM_AUTH_HEADER``) —
     never from ``spec.json`` on disk, never logged, never echoed.
  2. Stream the prepared file from disk via ``PUT <server>/upload``
     (constant RAM via ``providers.http.upload_file``).
  3. Verify the returned Blob Descriptor's ``sha256`` matches the
     locally computed hash.
  4. Delete ``tmp/<job_id>/`` unconditionally in ``finally``.

Light imports only at module top level: ``yt_dlp`` is imported inside
``download_media`` so ``server.py`` can safely reference ``QUALITY_PRESETS``
and ``normalize_quality`` without pulling heavy dependencies.
"""

import hashlib
import json
import logging
import os
import shutil
import subprocess
from pathlib import Path
from typing import Callable, Optional

from . import config
from .download import (
    _check_duration_after_download,
    _check_duration_before_download,
    patch_yt_dlp_extractors,
    yt_dlp_base_opts,
)
from .providers import http as provider_http

log = logging.getLogger("xray-transcriber.media_archive")

Emit = Callable[[dict], None]

QUALITY_PRESETS = ("audio", "480", "720", "1080", "2160", "max")
DEFAULT_QUALITY = "720"

_MIME_BY_EXT = {
    "mp4": "video/mp4",
    "m4v": "video/mp4",
    "webm": "video/webm",
    "mkv": "video/x-matroska",
    "mov": "video/quicktime",
    "m4a": "audio/mp4",
    "mp3": "audio/mpeg",
    "opus": "audio/opus",
    "ogg": "audio/ogg",
    "oga": "audio/ogg",
    "wav": "audio/wav",
    "flac": "audio/flac",
}

_MP4_COMPAT_VCODECS = {"h264", "avc1", "hevc", "hvc1", "hev1", "av1", "av01", "vp9", "vp09", "mpeg4"}
_MP4_COMPAT_ACODECS = {"aac", "mp4a", "mp3", "opus", "ac3", "eac3", "flac"}


def normalize_quality(value: Optional[str]) -> str:
    """Validate a quality preset name; empty/None -> DEFAULT_QUALITY, unknown -> ValueError."""
    if value is None or str(value).strip() == "":
        return DEFAULT_QUALITY
    q = str(value).strip().lower()
    if q not in QUALITY_PRESETS:
        raise ValueError(
            f"unknown quality preset {value!r}; expected one of {', '.join(QUALITY_PRESETS)}"
        )
    return q


def yt_dlp_format_for(quality: str) -> str:
    """Return the yt-dlp format selector for one normalized quality preset."""
    q = normalize_quality(quality)
    if q == "audio":
        return "bestaudio[ext=m4a]/bestaudio/best"
    if q in ("480", "720", "1080"):
        return (
            f"bestvideo[height<={q}][vcodec^=avc1]+bestaudio[acodec^=mp4a]/"
            f"best[height<={q}][ext=mp4]/"
            f"bestvideo[height<={q}]+bestaudio/"
            f"best[height<={q}]"
        )
    if q == "2160":
        return "bestvideo[height<=2160]+bestaudio/best[height<=2160]"
    # max — original / highest available resolution
    return "bestvideo+bestaudio/best"


def hash_file(path: Path, on_progress: Optional[Callable[[float], None]] = None) -> "tuple[str, int]":
    """Compute streaming SHA-256 hex digest and byte length of ``path``."""
    total = max(os.path.getsize(path), 1)
    h = hashlib.sha256()
    seen = 0
    last = -1.0
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
            seen += len(chunk)
            if on_progress:
                frac = min(seen / total, 1.0)
                if frac - last >= 0.05 or frac >= 1.0:
                    last = frac
                    on_progress(frac)
    return h.hexdigest(), seen


def probe_media(path: Path) -> dict:
    """Best-effort ffprobe inspection: duration, width, height, vcodec, acodec."""
    out = {"duration": None, "width": None, "height": None, "vcodec": None, "acodec": None}
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return out
    try:
        proc = subprocess.run(
            [
                ffprobe,
                "-v", "error",
                "-show_entries", "format=duration:stream=codec_type,codec_name,width,height",
                "-of", "json",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=True,
        )
        data = json.loads(proc.stdout)
    except Exception as exc:  # noqa: BLE001
        log.warning("ffprobe failed for %s: %s", path, exc)
        return out

    fmt = data.get("format") or {}
    try:
        dur = float(fmt.get("duration"))
        if dur > 0:
            out["duration"] = round(dur, 3)
    except (TypeError, ValueError):
        pass

    for stream in data.get("streams") or []:
        if not isinstance(stream, dict):
            continue
        stype = stream.get("codec_type")
        if stype == "video" and out["vcodec"] is None:
            out["vcodec"] = stream.get("codec_name") or None
            try:
                w = int(stream.get("width") or 0)
                h = int(stream.get("height") or 0)
                if w > 0 and h > 0:
                    out["width"] = w
                    out["height"] = h
            except (TypeError, ValueError):
                pass
        elif stype == "audio" and out["acodec"] is None:
            out["acodec"] = stream.get("codec_name") or None
    return out


def remux_faststart(src_path: Path, tmp_dir: Path, *, is_audio: bool = False) -> "tuple[Path, bool]":
    """Remux ``src_path`` losslessly with ``-movflags +faststart`` when possible.

    Returns ``(final_path, faststart)``.  Never triggers a slow lossy CPU
    re-encode: if stream-copy into MP4/M4A fails (e.g. VP9+Opus or exotic
    codec combination on 4K/Original), falls back cleanly to ``src_path``
    with ``faststart=False``.
    """
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return src_path, False

    ext = "m4a" if is_audio else "mp4"
    dst_path = tmp_dir / f"prepared.{ext}"
    if dst_path.resolve() == src_path.resolve():
        dst_path = tmp_dir / f"prepared_fs.{ext}"

    cmd = [
        ffmpeg,
        "-y",
        "-i", str(src_path),
        "-c", "copy",
        "-movflags", "+faststart",
        str(dst_path),
    ]
    try:
        subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=600,
            check=True,
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("faststart stream-copy remux failed for %s (%s); keeping original container", src_path, exc)
        try:
            if dst_path.exists():
                dst_path.unlink()
        except OSError:
            pass
        return src_path, False

    if not dst_path.is_file() or dst_path.stat().st_size == 0:
        try:
            if dst_path.exists():
                dst_path.unlink()
        except OSError:
            pass
        return src_path, False

    # Remove the pre-remux source so tmp/<job_id>/ holds only one copy.
    if src_path.resolve() != dst_path.resolve():
        try:
            src_path.unlink()
        except OSError:
            pass
    return dst_path, True


def extract_audio_from_media(media_path: Path, tmp_dir: Path) -> "tuple[Path, bool]":
    """Extract an audio-only track from ``media_path`` for transcription.

    Returns ``(audio_path, created_temp)``.  When ``media_path`` is already an
    audio container, returns it unchanged with ``created_temp=False``; when it
    is a video container, runs ``ffmpeg -vn -c:a copy`` (falling back to AAC
    128k if stream copy is incompatible with M4A).
    """
    ext = media_path.suffix.lstrip(".").lower()
    if ext in ("m4a", "mp3", "opus", "ogg", "oga", "wav", "flac"):
        return media_path, False

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required to extract audio for combined transcription")

    out_path = tmp_dir / "extracted_audio.m4a"
    attempts = [
        [ffmpeg, "-y", "-i", str(media_path), "-vn", "-c:a", "copy", str(out_path)],
        [ffmpeg, "-y", "-i", str(media_path), "-vn", "-c:a", "aac", "-b:a", "128k", str(out_path)],
    ]
    last_err = None
    for cmd in attempts:
        try:
            subprocess.run(cmd, capture_output=True, text=True, timeout=600, check=True)
            if out_path.is_file() and out_path.stat().st_size > 0:
                return out_path, True
        except Exception as exc:  # noqa: BLE001
            last_err = exc
            try:
                if out_path.exists():
                    out_path.unlink()
            except OSError:
                pass
    raise RuntimeError(f"failed to extract audio for transcription: {last_err or 'empty output'}")


def transcribe_local_audio(provider: str, info: dict, audio_path: Path, emit: Emit) -> dict:
    """Run the selected transcription engine on an already-downloaded local audio file."""
    prov = (provider or config.PROVIDER or "local").strip().lower()
    duration = float(info.get("duration") or 0.0)
    if prov == "assemblyai":
        from .providers import assemblyai

        if not config.ASSEMBLYAI_API_KEY:
            raise RuntimeError(assemblyai.KEY_MESSAGE)
        upload_url = assemblyai._upload(audio_path, emit)
        transcript = assemblyai._create_and_poll(upload_url, duration, emit)
        return assemblyai._build_result(info, transcript, duration)
    if prov == "deepgram":
        from .providers import deepgram

        if not config.DEEPGRAM_API_KEY:
            raise RuntimeError(deepgram.KEY_MESSAGE)
        data = deepgram._transcribe(audio_path, duration, emit)
        return deepgram._build_result(info, data, duration)
    if prov == "local":
        from . import pipeline

        if not config.HF_TOKEN:
            raise RuntimeError(pipeline.HF_TOKEN_MESSAGE)
        return pipeline._transcribe_align_diarize(info, audio_path, emit)
    raise RuntimeError(f"unknown transcription provider: {prov!r}")


def _mime_for_path(path: Path, *, is_audio: bool = False) -> "tuple[str, str]":
    ext = path.suffix.lstrip(".").lower() or ("m4a" if is_audio else "mp4")
    if is_audio and ext == "mp4":
        return "audio/mp4", "m4a"
    mime = _MIME_BY_EXT.get(ext, "audio/mp4" if is_audio else "video/mp4")
    return mime, ext


def download_media(url: str, tmp_dir: Path, quality: str, emit: Emit) -> "tuple[dict, Path]":
    """Probe metadata, enforce duration cap, and download media via yt-dlp."""
    import yt_dlp

    patch_yt_dlp_extractors()
    q = normalize_quality(quality)
    emit({"stage": "downloading", "progress": 0.0})

    base_opts = yt_dlp_base_opts(url)

    with yt_dlp.YoutubeDL(dict(base_opts)) as ydl:
        info = ydl.extract_info(url, download=False)

    if info.get("is_live"):
        raise RuntimeError("live streams are not supported")
    duration = info.get("duration")
    _check_duration_before_download(duration, config.MAX_DURATION_S)

    last_emitted = {"progress": -1.0}

    def hook(d: dict) -> None:
        if d.get("status") != "downloading":
            return
        total = d.get("total_bytes") or d.get("total_bytes_estimate")
        downloaded = d.get("downloaded_bytes")
        if not total or not downloaded:
            return
        progress = 0.60 * min(downloaded / total, 1.0)
        if progress - last_emitted["progress"] >= 0.01:
            last_emitted["progress"] = progress
            emit({"stage": "downloading", "progress": round(progress, 4)})

    dl_opts = dict(base_opts)
    dl_opts.update(
        {
            "format": yt_dlp_format_for(q),
            "outtmpl": str(tmp_dir / "source.%(ext)s"),
            "noprogress": True,
            "progress_hooks": [hook],
        }
    )
    if q in ("480", "720", "1080"):
        dl_opts["merge_output_format"] = "mp4"

    with yt_dlp.YoutubeDL(dl_opts) as ydl:
        dl_info = ydl.extract_info(url, download=True)
        media_path = Path(ydl.prepare_filename(dl_info))

    # When yt-dlp merges video+audio into mp4, prepare_filename can still
    # point at the pre-merge extension — locate the actual largest media file.
    if not media_path.is_file():
        candidates = [
            p for p in tmp_dir.iterdir()
            if p.is_file() and p.name not in ("spec.json", "prepared.json")
        ]
        candidates.sort(key=lambda p: p.stat().st_size, reverse=True)
        if not candidates:
            raise RuntimeError("download produced no media file")
        media_path = candidates[0]

    if not duration:
        probed = probe_media(media_path)
        real_duration = dl_info.get("duration") or probed.get("duration")
        _check_duration_after_download(real_duration, config.MAX_DURATION_S, media_path)

    emit({"stage": "downloading", "progress": 0.60})
    return info, media_path


def prepare_media(spec: dict, emit: Emit) -> dict:
    """Phase A runner: download -> faststart remux -> ffprobe -> streaming SHA-256."""
    job_id = spec["job_id"]
    url = spec["url"]
    quality = normalize_quality(spec.get("quality"))
    is_audio = quality == "audio"
    tmp_dir = config.TMP_DIR / job_id
    tmp_dir.mkdir(parents=True, exist_ok=True)

    info, raw_path = download_media(url, tmp_dir, quality, emit)

    emit({"stage": "remuxing", "progress": 0.65})
    final_path, faststart = remux_faststart(raw_path, tmp_dir, is_audio=is_audio)
    emit({"stage": "remuxing", "progress": 0.85})

    emit({"stage": "hashing", "progress": 0.85})
    probed = probe_media(final_path)

    def _on_hash(frac: float) -> None:
        emit({"stage": "hashing", "progress": round(0.85 + 0.15 * frac, 4)})

    sha256_hex, size_bytes = hash_file(final_path, on_progress=_on_hash)
    mime, ext = _mime_for_path(final_path, is_audio=is_audio)
    width = probed.get("width")
    height = probed.get("height")
    duration = probed.get("duration") or info.get("duration")
    if duration is not None:
        try:
            duration = round(float(duration), 3)
        except (TypeError, ValueError):
            duration = None

    prepared = {
        "sha256": sha256_hex,
        "size": size_bytes,
        "mime": mime,
        "ext": ext,
        "width": width,
        "height": height,
        "dim": f"{width}x{height}" if width and height else None,
        "duration": duration,
        "quality": quality,
        "vcodec": probed.get("vcodec"),
        "acodec": probed.get("acodec"),
        "faststart": faststart,
        "title": str(info.get("title") or ""),
        "channel": str(info.get("channel") or info.get("uploader") or ""),
        "file_name": final_path.name,
    }

    if spec.get("also_transcribe"):
        audio_path = None
        created_audio = False
        try:
            audio_path, created_audio = extract_audio_from_media(final_path, tmp_dir)
            tx_info = dict(info)
            if duration and not tx_info.get("duration"):
                tx_info["duration"] = duration
            tx_provider = spec.get("transcribe_provider") or config.PROVIDER
            prepared["transcription"] = transcribe_local_audio(
                tx_provider, tx_info, audio_path, emit
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("combined transcription failed (keeping prepared media): %s", exc)
            prepared["transcription_error"] = str(exc) or exc.__class__.__name__
        finally:
            if created_audio and audio_path is not None:
                try:
                    if audio_path.exists():
                        audio_path.unlink()
                except OSError:
                    pass

    return prepared


def _resolve_upload_targets(spec: dict) -> "list[dict]":
    """Build the ordered list of `{server_url, authorization}` targets from env."""
    raw_targets = (os.environ.get("BLOSSOM_UPLOAD_TARGETS") or "").strip()
    targets: list[dict] = []
    if raw_targets:
        try:
            parsed = json.loads(raw_targets)
        except ValueError as exc:
            raise RuntimeError(f"invalid BLOSSOM_UPLOAD_TARGETS JSON: {exc}") from exc
        if not isinstance(parsed, list) or not parsed:
            raise RuntimeError("BLOSSOM_UPLOAD_TARGETS must be a non-empty list")
        for item in parsed:
            if not isinstance(item, dict):
                continue
            s_url = str(item.get("server_url") or "").rstrip("/")
            auth = str(item.get("authorization") or "").strip()
            if s_url and auth.startswith("Nostr "):
                targets.append({"server_url": s_url, "authorization": auth})
    if not targets:
        auth_header = (os.environ.get("BLOSSOM_AUTH_HEADER") or "").strip()
        if not auth_header.startswith("Nostr "):
            raise RuntimeError("missing Blossom Authorization header in worker environment")
        server_url = str(spec.get("server_url") or "").rstrip("/")
        if not server_url:
            raise RuntimeError("missing Blossom server_url")
        targets.append({"server_url": server_url, "authorization": auth_header})
    return targets


def _upload_one_target(
    target: dict,
    media_path: Path,
    mime: str,
    expected_sha256: str,
    on_progress: Optional[Callable[[float], None]] = None,
) -> "tuple[str, dict]":
    server_url = target["server_url"].rstrip("/")
    desc = provider_http.upload_file(
        f"{server_url}/upload",
        media_path,
        method="PUT",
        headers={"Authorization": target["authorization"]},
        content_type=mime,
        on_progress=on_progress,
        timeout_s=1800.0,
    )
    returned_sha = str(desc.get("sha256") or "").strip().lower()
    if returned_sha != expected_sha256:
        raise RuntimeError(
            f"Blossom server {server_url} returned sha256 {returned_sha or '<missing>'}, "
            f"expected {expected_sha256}"
        )
    returned_url = str(desc.get("url") or "").strip()
    if not (returned_url.startswith("http://") or returned_url.startswith("https://")):
        raise RuntimeError(f"Blossom server {server_url} returned an invalid blob URL")
    return returned_url, desc


def upload_prepared_media(spec: dict, emit: Emit) -> dict:
    """Phase B runner: stream prepared file via PUT <server>/upload (+ optional mirrors)."""
    job_id = spec["job_id"]
    tmp_dir = config.TMP_DIR / job_id
    try:
        targets = _resolve_upload_targets(spec)
        primary_target = targets[0]
        mirror_targets = targets[1:]

        prepared = spec.get("prepared") or {}
        expected_sha256 = str(prepared.get("sha256") or "").strip().lower()
        if len(expected_sha256) != 64:
            raise RuntimeError("missing or invalid expected sha256")

        file_name = str(prepared.get("file_name") or "")
        if not file_name or Path(file_name).name != file_name:
            raise RuntimeError("invalid prepared file name")

        media_path = tmp_dir / file_name
        if not media_path.is_file():
            raise RuntimeError("prepared media file is no longer on disk (expired or cleaned up)")

        mime = str(prepared.get("mime") or "video/mp4")
        total_targets = len(targets)

        emit({"stage": "uploading", "progress": 0.0})

        def _make_progress(idx: int) -> Callable[[float], None]:
            def _on_upload(frac: float) -> None:
                overall = (idx + min(frac, 0.99)) / total_targets
                emit({"stage": "uploading", "progress": round(min(overall, 0.99), 4)})
            return _on_upload

        returned_url, desc = _upload_one_target(
            primary_target, media_path, mime, expected_sha256, on_progress=_make_progress(0)
        )

        fallbacks: list[str] = []
        mirror_errors: list[dict] = []
        for idx, m_target in enumerate(mirror_targets, start=1):
            try:
                m_url, _ = _upload_one_target(
                    m_target, media_path, mime, expected_sha256, on_progress=_make_progress(idx)
                )
                if m_url and m_url != returned_url and m_url not in fallbacks:
                    fallbacks.append(m_url)
            except Exception as exc:  # noqa: BLE001
                log.warning("mirror upload to %s failed: %s", m_target["server_url"], exc)
                mirror_errors.append(
                    {"server": m_target["server_url"], "error": str(exc) or exc.__class__.__name__}
                )

        emit({"stage": "uploading", "progress": 1.0})
        result = {
            "url": returned_url,
            "fallbacks": fallbacks,
            "mirror_errors": mirror_errors,
            "sha256": expected_sha256,
            "size": int(desc.get("size") or prepared.get("size") or 0),
            "mime": str(desc.get("type") or mime),
            "ext": prepared.get("ext"),
            "width": prepared.get("width"),
            "height": prepared.get("height"),
            "dim": prepared.get("dim"),
            "duration": prepared.get("duration"),
            "quality": prepared.get("quality"),
            "vcodec": prepared.get("vcodec"),
            "acodec": prepared.get("acodec"),
            "faststart": bool(prepared.get("faststart")),
            "server": primary_target["server_url"],
        }
        if prepared.get("transcription") is not None:
            result["transcription"] = prepared["transcription"]
        if prepared.get("transcription_error"):
            result["transcription_error"] = prepared["transcription_error"]
        return result
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
