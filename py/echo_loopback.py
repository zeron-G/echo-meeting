"""Capture a Windows playback endpoint as resampled mono PCM."""
import argparse
import base64
import json
import sys

import av
import numpy as np
import pyaudiowpatch as pyaudio


def emit(**message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def devices(audio):
    return list(audio.get_loopback_device_info_generator())


def normalize_loopback(samples, gain):
    # A low Windows playback volume can leave speech below live voice detection.
    # Raise quiet audio, limit peaks and avoid boosting the silent noise floor.
    rms = float(np.sqrt(np.mean(samples ** 2)))
    if rms < 5:
        return samples.astype(np.int16), gain
    peak = float(np.max(np.abs(samples)))
    desired = min(24.0, max(1.0, 2200 / rms))
    gain += (desired - gain) * (0.45 if desired < gain else 0.25)
    limited = min(gain, 31000 / peak)
    return (samples * limited).astype(np.int16), gain


def capture(audio, device, output_rate):
    channels = int(device["maxInputChannels"])
    rate = int(device["defaultSampleRate"])
    frames = max(1, rate // 25)
    resampler = av.AudioResampler(format="s16", layout="mono", rate=output_rate)
    gain = 1.0
    with audio.open(
        format=pyaudio.paInt16, channels=channels, rate=rate,
        input=True, input_device_index=device["index"], frames_per_buffer=frames,
    ) as stream:
        emit(ready=device["name"])
        while True:
            raw = stream.read(frames, exception_on_overflow=False)
            pcm = np.frombuffer(raw, dtype="<i2").reshape(-1, channels)
            mono, gain = normalize_loopback(pcm.mean(axis=1), gain)
            frame = av.AudioFrame.from_ndarray(mono.reshape(1, -1), format="s16", layout="mono")
            frame.sample_rate = rate
            for samples in resampler.resample(frame):
                payload = samples.to_ndarray().astype("<i2", copy=False).tobytes()
                emit(pcm=base64.b64encode(payload).decode("ascii"))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--device", default="")
    parser.add_argument("--rate", default=24000, type=int, choices=[16000, 24000])
    args = parser.parse_args()
    try:
        with pyaudio.PyAudio() as audio:
            if args.list:
                emit(devices=[item["name"] for item in devices(audio)])
            elif args.device:
                selected = next((item for item in devices(audio) if item["name"] == args.device), None)
                if selected is None:
                    raise ValueError("所选播放设备已断开。请选择当前的 Windows 播放设备。")
                capture(audio, selected, args.rate)
            else:
                capture(audio, audio.get_default_wasapi_loopback(), args.rate)
        return 0
    except BrokenPipeError:
        return 0
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
