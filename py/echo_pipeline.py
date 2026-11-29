"""Decode local media incrementally and run the selected speech recognizer."""
from __future__ import annotations

import argparse
import base64
import io
import json
import os
import sys
import wave

RATE = 16_000
CHUNK_BYTES = RATE * 2 * 30


def emit(**data):
    print(json.dumps(data, ensure_ascii=False), flush=True)


def media_chunks(path, seconds=30):
    import av

    with av.open(path) as source:
        if not source.streams.audio:
            raise ValueError("The selected file has no audio track.")
        audio = source.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        chunk_bytes = int(seconds * RATE) * 2
        cursor = 0.0
        pcm = bytearray()

        def converted_frames():
            for frame in source.decode(audio):
                yield from resampler.resample(frame)
            yield from resampler.resample(None)

        for frame in converted_frames():
            if frame.time is not None and not pcm:
                # Respect initial audio delay relative to the video timeline.
                origin = (source.start_time or 0) / av.time_base
                cursor = max(cursor, frame.time - origin)
            pcm.extend(bytes(frame.planes[0])[: frame.samples * 2])
            while len(pcm) >= chunk_bytes:
                yield cursor, bytes(pcm[:chunk_bytes])
                del pcm[:chunk_bytes]
                cursor += chunk_bytes / (RATE * 2)
        if pcm:
            yield cursor, bytes(pcm)


def wave_file(pcm):
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return out.getvalue()


def cue(start, end, text, **metadata):
    return {"start": round(start, 3), "end": round(end, 3), "text": text.strip(), **metadata}


def recognizer(provider, model, endpoint=""):
    if provider == "device":
        import numpy as np
        from faster_whisper import WhisperModel

        device = os.getenv("ECHO_WHISPER_DEVICE", "cpu")
        compute = os.getenv("ECHO_WHISPER_COMPUTE", "int8" if device == "cpu" else "float16")
        threads = int(os.getenv("ECHO_WHISPER_THREADS", min(8, os.cpu_count() or 4)))
        engine = WhisperModel(model, device=device, compute_type=compute, cpu_threads=threads)

        def recognize(pcm, start, live=False):
            audio = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768
            # Multilingual decoding detects each segment from its existing
            # encoder output. The initial tokenizer language avoids another pass.
            options = {"beam_size": 1, "temperature": 0.0} if live else {"beam_size": 5}
            segments, _ = engine.transcribe(
                audio, language="en", multilingual=True, task="transcribe",
                vad_filter=not live, condition_on_previous_text=False, **options,
            )
            return [
                cue(start + s.start, min(start + len(audio) / RATE, start + s.end), s.text)
                for s in segments if s.text.strip() and s.start < len(audio) / RATE
            ]

        return recognize

    if provider == "openai":
        from openai import OpenAI

        key = os.getenv("OPENAI_API_KEY")
        if not key:
            raise ValueError("Set OPENAI_API_KEY in the environment or choose On-device Whisper.")
        client = OpenAI(api_key=key, base_url="https://api.openai.com/v1", timeout=90)

        def request(pcm, start):
            # Legacy models with timestamps retain their specific response formats.
            options = {}
            if model == "whisper-1":
                options["response_format"] = "verbose_json"
            if model == "gpt-4o-transcribe-diarize":
                options.update(response_format="diarized_json", chunking_strategy="auto")
            result = client.audio.transcriptions.create(
                model=model, file=("segment.wav", wave_file(pcm), "audio/wav"), **options
            )
            segments = getattr(result, "segments", None) or []
            if segments:
                return [
                    cue(start + s.start, start + s.end, s.text, speaker=getattr(s, "speaker", None))
                    for s in segments if s.text.strip()
                ]
            text = result.text.strip()
            return [cue(start, start + len(pcm) / (RATE * 2), text)] if text else []

        return request

    import httpx

    if not endpoint.startswith(("http://", "https://")):
        raise ValueError("Configure the OpenAI-compatible transcription endpoint.")
    compatible = httpx.Client(timeout=90)

    def request_compatible(pcm, start):
        response = compatible.post(
            endpoint, data={"model": model},
            files={"file": ("segment.wav", wave_file(pcm), "audio/wav")},
        )
        response.raise_for_status()
        text = response.json()["text"].strip()
        return [cue(start, start + len(pcm) / (RATE * 2), text)] if text else []

    return request_compatible


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("path", nargs="?")
    parser.add_argument("--provider", choices=["device", "openai", "local"], default="device")
    parser.add_argument("--model", required=True)
    parser.add_argument("--endpoint", default="")
    parser.add_argument("--live", action="store_true")
    args = parser.parse_args()
    try:
        recognize = recognizer(args.provider, args.model, args.endpoint)
        if args.live:
            emit(ready=True)
            for line in sys.stdin:
                item = json.loads(line)
                pcm = base64.b64decode(item["audio"], validate=True)
                if not pcm or len(pcm) % 2 or len(pcm) > CHUNK_BYTES:
                    raise ValueError("Invalid live audio frame.")
                emit(cues=recognize(pcm, item["start"], live=True))
        else:
            if not args.path:
                raise ValueError("Select an audio or video file.")
            found_audio = False
            # Text-only services report chunk timing. Shorter chunks keep their
            # replay captions reasonably aligned with the source.
            seconds = 12 if args.provider != "device" and args.model not in (
                "whisper-1", "gpt-4o-transcribe-diarize"
            ) else 30
            for start, pcm in media_chunks(args.path, seconds):
                found_audio = True
                emit(cues=recognize(pcm, start), processed=start + len(pcm) / (RATE * 2))
            if not found_audio:
                raise ValueError("The selected file contains no decoded audio.")
        return 0
    except Exception as exc:
        print(f"{type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
