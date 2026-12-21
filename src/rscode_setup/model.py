"""Download the local models ahead of time, so the first Tab doesn't wait for a 1.6 GB download."""

import socket
import subprocess
import time
import urllib.request
from urllib.error import URLError

# Keep in sync with extension/src/server.js (a test checks it).
MODELS = {
    "small": "ggml-org/Qwen2.5-Coder-1.5B-Q8_0-GGUF",
    "large": "ggml-org/Qwen2.5-Coder-3B-Q8_0-GGUF",
    "instruct": "unsloth/Qwen3.5-2B-GGUF:Q8_0",
}


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port: int = s.getsockname()[1]
        return port


def fetch(repo: str, timeout_s: int = 1800) -> None:
    """llama-server downloads into the Hugging Face cache on start; stop it as soon as it answers /health."""
    port = _free_port()
    server = subprocess.Popen(
        [
            "llama-server",
            "-hf",
            repo,
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "-c",
            "512",
            "--no-webui",
            "--no-mmproj",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            if server.poll() is not None:
                msg = f"llama-server exited ({server.returncode}) while fetching {repo}"
                raise RuntimeError(msg)
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                    if r.status == 200:
                        return
            except URLError, OSError:
                pass
            time.sleep(1)
        msg = f"{repo} not ready after {timeout_s}s"
        raise TimeoutError(msg)
    finally:
        server.terminate()
        server.wait(10)
