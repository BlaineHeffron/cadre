#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.12,<3.14"
# dependencies = ["kokoro-onnx==0.7.0", "onnxruntime-gpu[cuda,cudnn]==1.32.0"]
# [tool.uv]
# override-dependencies = ["onnxruntime; sys_platform == 'never'"]
# ///
"""Speech worker: Kokoro-82M (Apache-2.0 weights) on the GPU, or the CPU without one.

Reads {"id", "text", "voice", "out"} lines on stdin, writes a WAV to "out" and answers {"id"} or {"id", "error"}.
"--setup" fetches the engine and model and exits; nothing else downloads them.
"""
import hashlib
import json
import os
import sys
import urllib.request
import wave

RELEASE = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/"
FILES = {
    "kokoro-v1.0.onnx": "beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a",
    "voices-v1.0.bin": "bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d",
}


def fetch(directory):
    os.makedirs(directory, exist_ok=True)
    for name, digest in FILES.items():
        path = os.path.join(directory, name)
        if os.path.exists(path):
            continue
        partial = f"{path}.{os.getpid()}"
        print(f"downloading {name}", file=sys.stderr, flush=True)
        urllib.request.urlretrieve(RELEASE + name, partial)
        with open(partial, "rb") as data:
            if hashlib.file_digest(data, "sha256").hexdigest() != digest:
                os.remove(partial)
                raise SystemExit(f"{name}: checksum mismatch")
        os.replace(partial, path)


def main():
    # stdout carries the protocol; anything a library prints goes to stderr.
    replies = os.fdopen(os.dup(1), "w", buffering=1)
    os.dup2(2, 1)
    directory = os.environ.get("CADRE_TTS_DIR") or os.path.expanduser("~/.dueno-fleet/tts")
    if "--setup" in sys.argv:
        fetch(directory)
        return
    if not all(os.path.exists(os.path.join(directory, name)) for name in FILES):
        raise SystemExit(f"no model in {directory}; run {__file__} --setup")

    import numpy as np
    import onnxruntime as ort
    from kokoro_onnx import Kokoro

    ort.preload_dlls()
    options = ort.SessionOptions()
    options.log_severity_level = 3
    # The GPU is shared: take memory as texts need it rather than doubling the arena.
    providers = [("CUDAExecutionProvider", {"arena_extend_strategy": "kSameAsRequested"}), "CPUExecutionProvider"]
    providers = [p for p in providers if (p if isinstance(p, str) else p[0]) in ort.get_available_providers()]
    session = ort.InferenceSession(os.path.join(directory, "kokoro-v1.0.onnx"), options, providers=providers)
    kokoro = Kokoro.from_session(session, os.path.join(directory, "voices-v1.0.bin"))

    def create(text, voice):
        return kokoro.create(text, voice=voice, lang="en-gb" if voice.startswith("b") else "en-us")

    create("Ready.", "af_heart")  # The first run initializes the device.
    print(f"speech engine ready on {session.get_providers()[0]}", file=sys.stderr, flush=True)
    replies.write(json.dumps({"ready": True}) + "\n")

    for line in sys.stdin:
        request = json.loads(line)
        try:
            samples, rate = create(request["text"], request["voice"])
            with wave.open(request["out"], "wb") as out:
                out.setnchannels(1)
                out.setsampwidth(2)
                out.setframerate(rate)
                out.writeframes((np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes())
            reply = {"id": request["id"]}
        except Exception as error:  # One unreadable text must not stop the worker.
            reply = {"id": request["id"], "error": str(error)}
        replies.write(json.dumps(reply) + "\n")


if __name__ == "__main__":
    main()
