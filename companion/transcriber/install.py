"""Install X-Ray's per-user Native Messaging host. Run with uv run --no-project."""

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

NAME = "com.xray.companion"
FIREFOX_ID = "xray@nostr-article-capture"
PROJECT = Path(__file__).resolve().parent


def manifest(browser, executable, extension_id):
    data = {
        "name": NAME,
        "description": "X-Ray media and transcription companion",
        "path": str(executable),
        "type": "stdio",
    }
    if browser == "firefox":
        data["allowed_extensions"] = [FIREFOX_ID]
    else:
        if not re.fullmatch("[a-p]{32}", extension_id):
            raise ValueError("Use the 32-letter X-Ray extension ID shown in Settings → Advanced.")
        data["allowed_origins"] = [f"chrome-extension://{extension_id}/"]
    return data


def manifest_path(browser, root):
    if sys.platform == "win32":
        directory = root / browser
    elif sys.platform == "darwin":
        product = {"chrome": "Google/Chrome", "chromium": "Chromium", "firefox": "Mozilla"}
        directory = Path.home() / "Library/Application Support" / product[browser] / "NativeMessagingHosts"
    elif browser == "firefox":
        directory = Path.home() / ".mozilla/native-messaging-hosts"
    else:
        config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
        directory = config / ("google-chrome" if browser == "chrome" else "chromium") / "NativeMessagingHosts"
    return directory / f"{NAME}.json"


def register_windows(browser, path, remove):
    import winreg

    vendor = {"chrome": r"Google\Chrome", "chromium": "Chromium", "firefox": "Mozilla"}
    key = rf"Software\{vendor[browser]}\NativeMessagingHosts\{NAME}"
    if remove:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
        except FileNotFoundError:
            pass
    else:
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, key) as handle:
            winreg.SetValueEx(handle, None, 0, winreg.REG_SZ, str(path))


def install_env(env_dir, local):
    # Save only tool directories. Never persist shell variables or credentials.
    tools = {name: shutil.which(name) for name in ("ffmpeg", "ffprobe", "node", "deno")}
    if not tools["ffmpeg"] or not tools["ffprobe"]:
        sys.exit("Install ffmpeg and ffprobe on PATH, then rerun this command.")
    if not tools["node"] and not tools["deno"]:
        print("For YouTube, also install Node.js or Deno and rerun setup.", file=sys.stderr)
    paths = sorted({str(Path(tool).absolute().parent) for tool in tools.values() if tool})
    cmd = ["uv", "sync", "--locked", "--no-editable", "--reinstall-package", "xray-transcriber"]
    # Registering a second browser or updating should preserve a local install.
    if local or (env_dir / "xray-local").exists():
        cmd += ["--extra", "local"]
    subprocess.run(cmd, cwd=PROJECT, env={**os.environ, "UV_PROJECT_ENVIRONMENT": str(env_dir)}, check=True)
    (env_dir / "xray-tools.json").write_text(json.dumps(paths), encoding="utf-8")
    if local:
        (env_dir / "xray-local").touch()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--chrome-id", metavar="ID")
    group.add_argument("--chromium-id", metavar="ID")
    group.add_argument("--firefox", action="store_true")
    parser.add_argument("--local", action="store_true", help="Also install WhisperX and the local model dependencies.")
    parser.add_argument("--unregister", action="store_true", help="Remove this browser's registration only.")
    args = parser.parse_args()
    browser = "firefox" if args.firefox else "chromium" if args.chromium_id else "chrome"
    root = (Path(os.environ["LOCALAPPDATA"]) if sys.platform == "win32" else Path.home()) / ".xray-companion"
    env_dir = root / "venv"
    executable = env_dir / ("Scripts/xray-companion.exe" if sys.platform == "win32" else "bin/xray-companion")
    path = manifest_path(browser, root)
    try:
        data = manifest(browser, executable, args.chrome_id or args.chromium_id)
    except ValueError as exc:
        parser.error(str(exc))
    if args.unregister:
        if sys.platform == "win32":
            register_windows(browser, path, True)
        path.unlink(missing_ok=True)
        print(f"Removed {browser} registration. Shared installation retained in {root}.")
        return
    install_env(env_dir, args.local)
    if not executable.is_file():
        sys.exit(f"Missing companion entry point: {executable}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    if sys.platform == "win32":
        register_windows(browser, path, False)
    print(f"Registered X-Ray for {browser} in {path}. Enable on-demand startup in Settings → Advanced.")


if __name__ == "__main__":
    main()
