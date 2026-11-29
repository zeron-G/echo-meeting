# Echo Meeting

Echo Meeting provides live bilingual captions and reports from audio or video. It runs as a standalone desktop app and also includes an Obsidian plugin.

## Standalone desktop app

On Windows, open `.build/Echo Meeting 0.4.0/Echo Meeting.exe` after packaging. Keep the application folder together. The package includes the Python runtime and providers. From a source checkout, run `npm run desktop` after installing the development dependencies.

```powershell
npm ci
uv venv --python 3.12 py/.venv
uv pip install --python py/.venv/Scripts/python.exe -r py/requirements-desktop.txt
npm run desktop
```

Use **开始会议** to start a recording with bilingual captions. **结束并生成报告** saves the audio and automatically produces the report. **导入视频或录音** starts processing a file. The standalone app keeps results in `%USERPROFILE%\Echo Meetings` on Windows. **成果文件** opens the selected meeting's folder containing the original media, `transcript.md`, `captions.vtt`, and `report.md`. The app lists recent sessions and supports seeking into playable media from caption timestamps.

The app defaults to OpenAI speech if the configured API key exists. **采集和语言设置** changes the provider, microphone, playback device, caption languages, and report language. On Windows, **录音来源** defaults to computer audio plus microphone. Choose computer audio only for a video or any meeting where your microphone is unnecessary. The audio meters show both inputs independently. The WASAPI capture follows the Windows default playback endpoint unless you select a specific device. If the meeting app routes to another headset or speaker, select that same endpoint.

A transparent, always-on-top bilingual caption window opens when recording starts. Drag it to reposition it, or use **悬浮字幕** to hide or restore it. The same control makes captions float while playing an imported video. The translation and report models reuse the local Codex OAuth sign-in.

In the desktop app, OpenAI source-text deltas start a provisional translation while the speaker is still talking. Codex OAuth streams the translation in the same caption row and can revise the wording as more source text arrives. Local Whisper starts translating as soon as it returns a recognized segment. The saved transcript and report use the post-meeting pass.

Run `npm run desktop:package` to build the Windows application folder. The packaging step uses `uv` and a Python 3.12 interpreter from the source environment.

## Obsidian workflows

- **Live meeting** — Open the Echo Meeting side panel and select **Start recording**. The panel shows each original utterance with its translation underneath. Stop to save the recording, finalize the captions, and write the report.
- **Recorded meeting** — Select **Import recording** to copy an audio or video file into the vault and process it. For media already in the vault, right-click it and select **Create Echo Meeting report**. Echo uses the first audio track.
- **Review** — Select **Play with captions** in the panel or run the corresponding command with the meeting note open. The player follows the timestamped captions. The note also links the WebVTT file for other players. Playback uses Obsidian's media codecs. The transcription backend can decode additional formats, such as MKV, even when the player cannot display the original.
- **Retry** — Run **Reprocess the active meeting note or media file**. This also works with recording embeds from the original version. The original media stays in place when a model request fails.

The report covers the overview, discussion, decisions, action items, and open questions. It cites transcript timestamps and includes owners and deadlines where the meeting states them. The subtitle pair defaults to Simplified Chinese and English. The panel keeps the original utterance visible while the translation is in flight.

## Model settings

| Task | Default | Alternatives |
| --- | --- | --- |
| Live speech recognition | On-device multilingual Whisper `small` | OpenAI `gpt-live-transcribe`, a larger on-device model, Azure Speech, or a compatible WebSocket server |
| Audio and video transcription | On-device Whisper `large-v3-turbo` | Higher-compute Whisper `large-v3`, OpenAI `gpt-transcribe`, or an OpenAI-compatible endpoint |
| Subtitle translation | Codex OAuth `gpt-6-luna` | Configure another model available to your sign-in |
| Meeting report | Codex OAuth `gpt-6.2-sol` | Configure a compatible text model and report language |

On-device speech recognition runs on the machine and supports CPU inference. The local live path emits captions in short speech segments, with pauses triggering earlier submission. By default, Echo runs the selected file model after a live session to refine the transcript. On OpenAI Realtime, voiced PCM frames are streamed and original-text deltas are shown before the final segment. Translation starts when a segment finalizes. CPU speed, network latency, and speech length affect when the bilingual row completes.

OpenAI speech recognition uses the official API and needs `OPENAI_API_KEY`. [Live transcription](https://developers.openai.com/api/docs/guides/realtime-transcription) · [File transcription](https://developers.openai.com/api/docs/guides/speech-to-text)

With a configured key, a fresh install selects OpenAI for both live and file transcription. Existing provider selections are preserved. On Windows, Echo reads `%LOCALAPPDATA%\EchoMeeting\credentials.env` for per-user credentials outside the vault. The vault credentials file can override these values.

The default text providers use the file-backed Codex sign-in on the same machine through [codex_oauth](https://github.com/zeron-G/codex_oauth). The transport sends transcript text to the Codex backend. Model availability depends on the signed-in account. No speech audio is sent by the OAuth text transport.

## Install on desktop

Requires Node.js, Python 3.12, and an Obsidian desktop vault. PyAV includes the required FFmpeg libraries.

```powershell
npm ci
npm run install-plugin -- "D:\path\to\your-vault"

uv venv --python 3.12 py/.venv
uv pip install --python py/.venv/Scripts/python.exe -r py/requirements.txt
```

On macOS or Linux, use `py/.venv/bin/python` in the install command. In Obsidian, enable **Echo Meeting** under **Community plugins**. Set **Python path** to the absolute path of this checkout's virtual environment interpreter. You can also create the environment in the installed plugin's `py/.venv` and leave **Python path** blank.

Run `codex login` on the same machine if you need to create a Codex sign-in. The SDK reads `~/.codex/auth.json`, or the path given by `CODEX_OAUTH_AUTH_JSON`. If your Codex installation uses an OS keychain, configure file-backed login for this SDK. Credential settings are read from environment variables and, optionally, assignment lines in the configured credentials file. See `env.sh.example`.

The first on-device run downloads a Whisper model. To warm the cache before starting a meeting, run this with the configured Python interpreter:

```powershell
py/.venv/Scripts/python.exe -c 'from faster_whisper.utils import download_model; download_model("small"); download_model("large-v3-turbo")'
```

## Audio sources

The default input is your microphone. For an online meeting using headphones, configure **System audio (2nd source)** with a loopback or virtual input to capture the remote participants as well. On macOS, the existing Azure Speech mode also supports a separately installed EchoCapture helper. With that helper, the live transcript can contain remote audio that is absent from the saved microphone file. Echo retains the live transcript for the report in that mode.

Echo Meeting is forked from [Junjie Luo's original project](https://github.com/jluo41/echo-meeting). See [LICENSE](LICENSE).
