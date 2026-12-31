#!/usr/bin/env python3
"""Small faster-whisper CLI for fleet-transcribe.sh.

The project script expects a command shaped like:
  faster-whisper AUDIO --model MODEL --language LANG --output_dir DIR --output_format txt

This wrapper keeps the dependency local and writes a plain transcript file beside
the audio. It intentionally performs no action-item extraction or summarization.

With --serve it keeps the model loaded instead: it prints {"serving": true}, then
{"ready": true} once loaded, and reads
{"id", "audio"} lines on stdin and answers {"id", "text"} or {"id", "error"}.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Transcribe one audio file with faster-whisper")
    parser.add_argument("audio", nargs="?", help="Audio file to transcribe")
    parser.add_argument("--serve", action="store_true", help="Transcribe the files named on stdin")
    parser.add_argument("--model", default="base.en", help="faster-whisper model name or path")
    parser.add_argument("--language", default="en", help="Language hint")
    parser.add_argument("--output_dir", default=".", help="Output directory")
    parser.add_argument("--output_format", default="txt", choices=["txt"], help="Only txt is supported")
    parser.add_argument("--device", default="cpu", help="faster-whisper device, default cpu")
    parser.add_argument("--compute_type", default="int8", help="faster-whisper compute type, default int8")
    args = parser.parse_args()
    if not args.serve and not args.audio:
        parser.error("audio is required")
    return args


def transcribe(model, audio: str, language: str):
    return model.transcribe(audio, language=language or None, vad_filter=True)


def serve(model, language: str, replies) -> None:
    replies.write(json.dumps({"ready": True}) + "\n")
    for line in sys.stdin:
        request = json.loads(line)
        try:
            segments, _ = transcribe(model, request["audio"], language)
            text = " ".join(filter(None, (segment.text.strip() for segment in segments)))
            reply = {"id": request["id"], "text": text}
        except Exception as error:  # One unreadable clip must not stop the worker.
            reply = {"id": request["id"], "error": str(error)}
        replies.write(json.dumps(reply) + "\n")


def main() -> int:
    args = parse_args()
    if args.serve:
        # stdout carries the protocol; anything a library prints goes to stderr.
        replies = os.fdopen(os.dup(1), "w", buffering=1)
        os.dup2(2, 1)
        replies.write(json.dumps({"serving": True}) + "\n")
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print("faster-whisper is not installed in this Python environment", file=sys.stderr)
        return 3

    if args.serve:
        serve(WhisperModel(args.model, device=args.device, compute_type=args.compute_type), args.language, replies)
        return 0

    audio_path = Path(args.audio)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    output_path = output_dir / f"{audio_path.stem}.txt"

    model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type)
    segments, info = transcribe(model, str(audio_path), args.language)

    with output_path.open("w", encoding="utf-8") as handle:
        handle.write(f"# Transcript: {audio_path.name}\n\n")
        if info.language:
            handle.write(f"Language: {info.language}")
            if info.language_probability is not None:
                handle.write(f" ({info.language_probability:.2f})")
            handle.write("\n\n")
        for segment in segments:
            text = segment.text.strip()
            if not text:
                continue
            handle.write(f"[{segment.start:0.2f} - {segment.end:0.2f}] {text}\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
