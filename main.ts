import {
	App,
	FileSystemAdapter,
	ItemView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	WorkspaceLeaf,
	addIcon,
	normalizePath,
	moment,
} from "obsidian";

const VIEW_TYPE_ECHO = "echo-meeting-panel";
const DEFAULT_ECHO_BIN = `${homedir()}/Desktop/EchoCapture/EchoCapture.app/Contents/MacOS/echo-capture`;
const ECHO_ICON = "echo-mic";
// Mic capsule + echo arcs on both sides (100x100, Lucide-style stroke).
const ECHO_ICON_SVG = `<g fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round" stroke-linejoin="round">
<rect x="41" y="12" width="18" height="38" rx="9"/>
<path d="M30 44 a20 20 0 0 0 40 0"/>
<path d="M50 64 v16"/>
<path d="M38 84 h24"/>
<path d="M72 32 a16 16 0 0 1 0 22"/>
<path d="M83 24 a28 28 0 0 1 0 38"/>
<path d="M28 32 a16 16 0 0 0 0 22"/>
<path d="M17 24 a28 28 0 0 0 0 38"/>
</g>`;

type Phase = "idle" | "starting" | "recording" | "importing" | "transcribing"
	| "translating" | "summarizing" | "done" | "error";
import { spawn } from "child_process";
import { homedir } from "os";
import { randomUUID } from "crypto";
import { promises as fsp } from "fs";
import { join as pathJoin } from "path";
import * as SpeechSDK from "microsoft-cognitiveservices-speech-sdk";
import { CAPTURE_WORKLET, LiveSpeech, localSpeech, openAISpeech, runPython } from "./speech";
import type { PythonCommand } from "./speech";
import { isMedia, MEDIA_EMBED, MEDIA_FORMATS, noteCaptions, transcript, translateCues, vtt } from "./meeting";
import type { Cue } from "./meeting";
import { readEchoEnv } from "./credentials";

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

type Mode = "batch" | "realtime";

interface EchoSettings {
	mode: Mode;
	noteFolder: string;
	audioFolder: string;
	filePrefix: string;
	/** Whole-file speech provider: on-device, OpenAI, or a compatible server. */
	sttProvider: "openai" | "local" | "device";
	/** OpenAI model (provider=openai). Key from env.sh, never persisted here. */
	openaiModel: string;
	/** Optional vault-level credentials file override. */
	envPath: string;
	/** Local batch STT endpoint (whole-file, best quality = large-v3). */
	sttUrl: string;
	sttModel: string;
	/** Realtime streaming endpoint (WebSocket, turbo model server-side). */
	sttStreamUrl: string;
	/** Streaming model selector sent as the first WS message. */
	streamModel: string;
	/** Audio input device id to capture; blank = system default mic. */
	inputDeviceId: string;
	/** 2nd input (e.g. BlackHole) mixed with the mic; blank = mic only. */
	systemDeviceId: string;
	/** Use the EchoCapture helper (native system-audio tap) over WebSocket. */
	systemViaWs: boolean;
	systemWsUrl: string;
	/** Plugin auto-spawns/kills the EchoCapture helper (no terminal). */
	autoEchoCapture: boolean;
	echoCapturePath: string;
	/** Decide system-source automatically from the default output device. */
	autoByOutput: boolean;
	/** Use Azure speaker diarization (split each channel into S1/S2…). */
	diarize: boolean;
	/** After a realtime session, re-transcribe the full file via batch. */
	reTranscribe: boolean;
	/** Batch mode only: transcribe + summarize automatically on stop. */
	autoProcess: boolean;
	summaryModel: string;
	translationModel: string;
	languageA: string;
	languageB: string;
	reportLanguage: string;
	whisperLiveModel: string;
	whisperFileModel: string;
	openaiLiveModel: string;
	pythonPath: string;
	scriptPath: string;
}

const DEFAULT_SETTINGS: EchoSettings = {
	mode: "realtime",
	noteFolder: "1-EVENT-SPACE/Meeting",
	audioFolder: "_WorkSpace/AssetStore/Recordings",
	filePrefix: "meeting",
	sttProvider: "device",
	openaiModel: "gpt-transcribe",
	envPath: "",
	sttUrl: "",
	sttModel: "whisper-1",
	sttStreamUrl: "",
	streamModel: "on-device",
	inputDeviceId: "",
	systemDeviceId: "",
	systemViaWs: false,
	systemWsUrl: "ws://127.0.0.1:9123",
	autoEchoCapture: true,
	echoCapturePath: "",
	autoByOutput: true,
	diarize: true,
	reTranscribe: true,
	autoProcess: true,
	summaryModel: "codex/gpt-6.2-sol",
	translationModel: "codex/gpt-6-luna",
	languageA: "Simplified Chinese",
	languageB: "English",
	reportLanguage: "Simplified Chinese",
	whisperLiveModel: "small",
	whisperFileModel: "large-v3-turbo",
	openaiLiveModel: "gpt-live-transcribe",
	pythonPath: "",
	scriptPath: "",
};

const STREAM_SAMPLE_RATE = 16000;

function shQuote(s: string): string {
	return `'${s.replace(/'/g, "'\\''")}'`;
}

/** AudioWorklet: Float32 mic frames -> Int16 PCM posted to the main thread. */
const PCM_WORKLET = `
class EchoPCM extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      const out = new Int16Array(ch.length);
      for (let i = 0; i < ch.length; i++) {
        const s = Math.max(-1, Math.min(1, ch[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
      this.port.postMessage(out.buffer, [out.buffer]);
    }
    return true;
  }
}
registerProcessor('echo-pcm', EchoPCM);
`;

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default class EchoMeetingPlugin extends Plugin {
	settings!: EchoSettings;

	// recording (shared)
	private mediaStream: MediaStream | null = null;
	private recorder: MediaRecorder | null = null;
	private recordingFile: TFile | null = null;
	private recordingNote: TFile | null = null;
	private writes = Promise.resolve();
	private writeError: unknown;
	private busy = false;
	private disposed = false;
	private readonly lifetime = new AbortController();
	private startedAt = 0;
	private timerId: number | null = null;
	private statusEl: HTMLElement | null = null;
	private activeMode: Mode = "batch";

	// realtime streaming
	private audioCtx: AudioContext | null = null;
	private workletNode: AudioWorkletNode | null = null;
	private srcNode: MediaStreamAudioSourceNode | null = null;
	private ws: WebSocket | null = null;
	private finals: Cue[] = [];
	private liveSpeech: LiveSpeech | null = null;
	private liveWarning = "";
	private translationWarning = "";
	private liveFailed = false;
	private queuedTranslations: Cue[] = [];
	private translationTimer: number | null = null;
	private translations = Promise.resolve();
	private partial = "";
	private liveNote: TFile | null = null;
	private captionWrites = Promise.resolve();
	private azureRecognizer: SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber | null =
		null;
	// 2nd Azure recognizer for EchoCapture system audio (the far end)
	private azureSysRecognizer:
		| SpeechSDK.SpeechRecognizer
		| SpeechSDK.ConversationTranscriber
		| null = null;
	private azureSysPush: SpeechSDK.PushAudioInputStream | null = null;
	private sysWs: WebSocket | null = null;
	private echoCaptureProc: ReturnType<typeof spawn> | null = null;
	private activeUseSystem = false;
	private legacyStart = 0;
	// dual-source mixing
	private micStream: MediaStream | null = null;
	private sysStream: MediaStream | null = null;
	private mixCtx: AudioContext | null = null;
	private azureCtx: AudioContext | null = null;
	private azurePush: SpeechSDK.PushAudioInputStream | null = null;

	// panel
	private view: EchoMeetingView | null = null;
	private phase: Phase = "idle";
	private lastNote: TFile | null = null;
	private progress = "";
	private lastViewAt = 0;
	private lastViewPhase: Phase | null = null;

	get isRecording(): boolean {
		return this.recorder !== null && this.recorder.state === "recording";
	}

	async onload() {
		await this.loadSettings();

		addIcon(ECHO_ICON, ECHO_ICON_SVG);

		this.statusEl = this.addStatusBarItem();
		this.renderStatus();

		this.registerView(VIEW_TYPE_ECHO, (leaf) => {
			this.view = new EchoMeetingView(leaf, this);
			return this.view;
		});

		// Mic-with-echo icon opens the panel (which shows the plan + start/stop).
		this.addRibbonIcon(ECHO_ICON, "Echo: open meeting panel", () => {
			void this.activateView();
		});

		this.addCommand({
			id: "open-panel",
			name: "Open meeting panel",
			callback: () => void this.activateView(),
		});

		this.addCommand({
			id: "toggle-meeting-recording",
			name: "Start/stop meeting recording",
			callback: () => void this.toggleRecording(),
		});

		this.addCommand({
			id: "process-current-note",
			name: "Reprocess the active meeting note or media file",
			callback: () => void this.processActiveNote(),
		});

		this.addCommand({
			id: "import-meeting-media",
			name: "Import and process a meeting video or audio file",
			callback: () => this.chooseMedia(),
		});
		this.addCommand({
			id: "play-meeting-captions",
			name: "Play current meeting with bilingual captions",
			callback: () => void this.playLastMeeting(this.app.workspace.getActiveFile()),
		});
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			if (file instanceof TFile && isMedia(file.name)) {
				menu.addItem(item => item.setTitle("Create Echo Meeting report").setIcon(ECHO_ICON)
					.onClick(() => void this.importVaultMedia(file)));
			}
		}));
		this.addSettingTab(new EchoSettingTab(this.app, this));
	}

	async onunload() {
		this.disposed = true;
		this.lifetime.abort(new Error("Echo Meeting was unloaded."));
		if (this.isRecording) await this.stopRecording();
		this.stopTimer();
		this.teardownStream();
		this.teardownRealtime();
	}

	/* -------------------------------------------------------------- */
	/* Panel (sidebar)                                                */
	/* -------------------------------------------------------------- */

	async activateView() {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(VIEW_TYPE_ECHO)[0];
		if (!leaf) {
			const right = workspace.getRightLeaf(false);
			if (!right) return;
			leaf = right;
			await leaf.setViewState({ type: VIEW_TYPE_ECHO, active: true });
		}
		workspace.revealLeaf(leaf);
		this.updateView();
	}

	private updateView(force = false) {
		if (!this.view) return;
		// Coalesce frequent speech deltas while rendering phase changes immediately.
		const now = Date.now();
		if (!force && this.phase === this.lastViewPhase && now - this.lastViewAt < 250) return;
		this.lastViewAt = now;
		this.lastViewPhase = this.phase;
		this.view.render();
	}

	/** Snapshot the panel reads to render itself. */
	panelSnapshot() {
		const batchModel = this.settings.sttProvider === "openai" ? this.settings.openaiModel :
			this.settings.sttProvider === "device" ? this.settings.whisperFileModel : this.settings.sttModel;
		const liveModel = this.settings.streamModel === "openai" ? this.settings.openaiLiveModel :
			this.settings.streamModel === "on-device" ? this.settings.whisperLiveModel : this.settings.streamModel;
		return {
			phase: this.phase,
			busy: this.busy,
			recording: this.isRecording,
			seconds: this.isRecording ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
			model: this.settings.mode === "realtime" ? liveModel : batchModel,
			languages: [this.settings.languageA, this.settings.languageB],
			captions: this.finals.slice(-50),
			partial: this.partial,
			progress: this.progress,
			warning: [this.liveWarning, this.translationWarning].filter(Boolean).join("\n"),
			notePath: this.lastNote?.path,
		};
	}

	/* -------------------------------------------------------------- */
	/* Recording control                                              */
	/* -------------------------------------------------------------- */

	async toggleRecording() {
		if (this.busy || this.disposed) return;
		await this.runTask(async () => {
			if (this.isRecording) await this.stopRecording();
			else await this.startRecording();
		});
	}

	private async runTask(task: () => Promise<void>) {
		if (this.busy || this.disposed) return;
		this.busy = true;
		this.progress = "";
		this.updateView(true);
		try {
			await task();
		} catch (error) {
			this.phase = "error";
			this.progress = this.msg(error);
			if (!this.disposed) new Notice("Echo Meeting · " + this.progress);
		} finally {
			this.busy = false;
			this.renderStatus(true);
		}
	}

	private async startRecording() {
		this.phase = "starting";
		this.resetCaptions();
		this.updateView(true);
		this.activeMode = this.settings.mode;
		try {
			this.mediaStream = await this.buildInputStream();
			this.lifetime.signal.throwIfAborted();
			const mime = this.pickMimeType();
			const recorder = new MediaRecorder(this.mediaStream, mime ? { mimeType: mime } : undefined);
			const name = this.meetingName();
			await this.ensureFolder(this.settings.audioFolder);
			const audioPath = normalizePath(this.settings.audioFolder + "/" + name + "." + this.extFor(recorder.mimeType || mime || "audio/webm"));
			const audio = await this.app.vault.createBinary(audioPath, new ArrayBuffer(0));
			const note = await this.createMeetingNote(audio, name);
			this.recordingFile = audio;
			this.recordingNote = note;
			this.writes = Promise.resolve();
			this.writeError = undefined;
			this.recorder = recorder;
			recorder.ondataavailable = (event: BlobEvent) => {
				if (!event.data.size) return;
				this.writes = this.writes.then(async () => {
					if (!this.writeError) await this.appendMedia(audio, await event.data.arrayBuffer());
				}).catch(error => {
					this.writeError = error;
					new Notice("Echo Meeting could not write recording audio. " + this.msg(error));
					if (!this.busy && this.isRecording) void this.toggleRecording();
				});
			};
			recorder.start(1000);
			this.startedAt = Date.now();
			this.phase = "recording";
			recorder.onstop = () => {
				// Devices can end the stream without a click on Stop.
				if (!this.disposed) void this.runTask(() => this.finalizeRecording());
			};
			this.startTimer();
			this.renderStatus(true);
			if (this.activeMode === "realtime") await this.beginRealtime(note);
			if (recorder.state === "inactive" && this.recordingNote) await this.finalizeRecording();
		} catch (error) {
			this.teardownStream();
			this.teardownRealtime();
			throw error;
		}
	}

	private async stopRecording() {
		const recorder = this.recorder;
		if (!recorder || recorder.state === "inactive") return;
		await new Promise<void>(resolve => {
			recorder.onstop = () => resolve();
			recorder.stop();
		});
		await this.finalizeRecording();
	}

	private async finalizeRecording() {
		this.stopTimer();
		this.stopAudioGraph();
		this.teardownStream();
		await this.writes;
		const note = this.recordingNote;
		const audio = this.recordingFile;
		this.recordingFile = null;
		this.recordingNote = null;
		if (!note || !audio) return;
		this.phase = "transcribing";
		this.progress = "Saving captions";
		this.updateView(true);
		try {
			if (this.activeMode === "realtime" && !this.disposed) {
				await this.finishRealtime();
				if (this.finals.length) await this.saveCaptions(note, this.finals);
			}
			if (this.writeError) throw this.writeError;
			if (this.disposed) return;
			if (this.activeMode === "realtime") {
				const batch = !this.finals.length || (!this.activeUseSystem && (this.settings.reTranscribe || this.liveFailed));
				if (batch) await this.process(note, audio, this.finals);
				else await this.finishReport(note, this.finals);
			} else if (this.settings.autoProcess) {
				await this.process(note, audio);
			} else {
				this.phase = "done";
				this.progress = "Recording saved";
			}
		} finally {
			this.liveNote = null;
			this.activeUseSystem = false;
			this.teardownRealtime();
		}
	}

	private resetCaptions() {
		this.finals = [];
		this.partial = "";
		this.liveWarning = "";
		this.translationWarning = "";
		this.liveFailed = false;
		this.legacyStart = 0;
		this.queuedTranslations = [];
	}

	private async beginRealtime(note: TFile) {
		this.liveNote = note;
		try {
			if (this.settings.streamModel === "azure-direct") {
				let useSystem = this.settings.systemViaWs;
				if (this.settings.autoByOutput && process.platform === "darwin") useSystem = await this.isHeadphoneOutput();
				this.activeUseSystem = useSystem;
				if (useSystem && this.settings.autoEchoCapture) await this.spawnEchoCapture(this.wsPort());
				await this.startAzure();
				if (useSystem) await this.startAzureSystemWs();
			} else if (this.settings.streamModel === "on-device" || this.settings.streamModel === "openai") {
				await this.startSpeechCapture();
			} else {
				await this.openStream();
			}
		} catch (error) {
			this.onLiveError(error);
			this.teardownRealtime();
		}
	}

	private onLiveError(error: unknown) {
		if (this.disposed) return;
		this.liveFailed = true;
		this.liveWarning = "Live captions paused. " + this.msg(error);
		this.partial = "";
		this.updateView(true);
	}

	private async startSpeechCapture() {
		const env = await this.readEnv();
		const openAI = this.settings.streamModel === "openai";
		const key = env.OPENAI_API_KEY;
		if (openAI && !key) throw new Error("Set OPENAI_API_KEY or choose On-device Whisper.");
		const sampleRate = openAI ? 24000 : 16000;
		const ctx = new AudioContext({ sampleRate });
		this.audioCtx = ctx;
		const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
		try {
			await ctx.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}
		await ctx.resume();
		const source = ctx.createMediaStreamSource(this.mediaStream as MediaStream);
		const node = new AudioWorkletNode(ctx, "echo-frames", { channelCount: 1, channelCountMode: "explicit" });
		const engine = openAI
			? openAISpeech(key, this.settings.openaiLiveModel, text => { this.partial = text; this.updateView(); })
			: localSpeech(this.pythonCommand("echo_pipeline.py", env), this.settings.whisperLiveModel);
		const speech = new LiveSpeech(engine, sampleRate, (Date.now() - this.startedAt) / 1000,
			cues => this.onCues(cues), error => this.onLiveError(error));
		this.liveSpeech = speech;
		node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => speech.push(event.data);
		this.srcNode = source;
		this.workletNode = node;
		source.connect(node).connect(ctx.destination);
	}

	/* -------------------------------------------------------------- */
	/* Azure Speech SDK — direct (bypasses the server relay)          */
	/* -------------------------------------------------------------- */

	private readEnv() {
		return readEchoEnv(this.envFile());
	}

	private async startAzure() {
		const env = await this.readEnv();
		const key = env.AZURE_SPEECH_KEY;
		const region = env.AZURE_SPEECH_REGION || "eastus";
		if (!key) throw new Error("AZURE_SPEECH_KEY missing in env.sh");

		const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
		// Switch languages mid-stream (English <-> Chinese).
		speechConfig.setProperty(
			SpeechSDK.PropertyId.SpeechServiceConnection_LanguageIdMode,
			"Continuous",
		);
		const auto = SpeechSDK.AutoDetectSourceLanguageConfig.fromLanguages([
			"en-US",
			"zh-CN",
		]);
		let audioConfig: SpeechSDK.AudioConfig;
		if (this.settings.systemDeviceId && this.mediaStream) {
			// Dual source: push the MIXED stream's PCM into Azure.
			const fmt = SpeechSDK.AudioStreamFormat.getWaveFormatPCM(STREAM_SAMPLE_RATE, 16, 1);
			const push = SpeechSDK.AudioInputStream.createPushStream(fmt);
			this.azurePush = push;
			audioConfig = SpeechSDK.AudioConfig.fromStreamInput(push);
			await this.pumpMixedToPush(push);
		} else {
			audioConfig = this.settings.inputDeviceId
				? SpeechSDK.AudioConfig.fromMicrophoneInput(this.settings.inputDeviceId)
				: SpeechSDK.AudioConfig.fromDefaultMicrophoneInput();
		}
		// Show the 🎙️ source tag when there's a 2nd channel or diarization on.
		const base = this.activeUseSystem || this.settings.diarize ? "🎙️" : "";
		this.azureRecognizer = await this.startAzureRec(
			speechConfig,
			auto,
			audioConfig,
			base,
			true,
		);
	}

	/**
	 * Create + start an Azure recognizer for one channel. With diarization on,
	 * uses ConversationTranscriber → tags each line with the speaker (S1/S2…).
	 */
	private async startAzureRec(
		speechConfig: SpeechSDK.SpeechConfig,
		auto: SpeechSDK.AutoDetectSourceLanguageConfig,
		audioConfig: SpeechSDK.AudioConfig,
		source: string,
		showPartial: boolean,
	): Promise<SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber> {
		const onErr = (msg: string) => {
			console.error("[echo-meeting] azure canceled:", msg);
		};
		if (this.settings.diarize) {
			const tr = SpeechSDK.ConversationTranscriber.FromConfig(speechConfig, auto, audioConfig);
			tr.transcribing = (_s, e) => {
				if (showPartial) {
					this.partial = e.result.text;
					this.renderStatus();
				}
			};
			tr.transcribed = (_s, e) => {
				if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) {
					this.onAzureFinal(e.result.text, this.spkTag(source, e.result.speakerId));
				}
			};
			tr.canceled = (_s, e) => onErr(e.errorDetails);
			await new Promise<void>((resolve, reject) => {
				tr.startTranscribingAsync(() => resolve(), (err) => reject(new Error(String(err))));
			});
			return tr;
		}
		const rec = SpeechSDK.SpeechRecognizer.FromConfig(speechConfig, auto, audioConfig);
		rec.recognizing = (_s, e) => {
			if (showPartial) {
				this.partial = e.result.text;
				this.renderStatus();
			}
		};
		rec.recognized = (_s, e) => {
			if (e.result.reason === SpeechSDK.ResultReason.RecognizedSpeech && e.result.text) {
				this.onAzureFinal(e.result.text, source ? `${source} ` : "");
			}
		};
		rec.canceled = (_s, e) => onErr(e.errorDetails);
		await new Promise<void>((resolve, reject) => {
			rec.startContinuousRecognitionAsync(
				() => resolve(),
				(err) => reject(new Error(String(err))),
			);
		});
		return rec;
	}

	/** "🎙️" + "Guest-2" -> "🎙️ S2 ". */
	private spkTag(source: string, speakerId?: string): string {
		const src = source || "🗣️";
		if (!speakerId || speakerId === "Unknown") return `${src} `;
		const n = /(\d+)/.exec(speakerId);
		return `${src} S${n ? n[1] : speakerId} `;
	}

	private onAzureFinal(text: string, tag: string) {
		const end = Math.max(0.1, (Date.now() - this.startedAt) / 1000);
		this.onCues([{ start: this.legacyStart, end, text, speaker: tag.trim() }]);
		this.legacyStart = end;
	}

	/* -------------------------------------------------------------- */
	/* EchoCapture helper management + output-device detection        */
	/* -------------------------------------------------------------- */

	private wsPort(): number {
		try {
			return Number(new URL(this.settings.systemWsUrl).port) || 9123;
		} catch {
			return 9123;
		}
	}

	/** Spawn the native EchoCapture helper streaming on ws://…:port. */
	private spawnEchoCapture(port: number): Promise<void> {
		return new Promise((resolve) => {
			const bin = this.settings.echoCapturePath || DEFAULT_ECHO_BIN;
			try {
				const proc = spawn(bin, ["--ws", String(port)]);
				this.echoCaptureProc = proc;
				proc.on("error", (e) => {
					console.error("[echo-meeting] EchoCapture spawn error", e);
					new Notice("Echo: 无法启动 EchoCapture — 检查设置里的路径");
				});
				proc.stderr?.on("data", (d: Buffer) =>
					console.log("[echo-capture]", d.toString().trim()),
				);
			} catch (e) {
				console.error("[echo-meeting] EchoCapture spawn threw", e);
			}
			// Give the ws server ~1.2s to come up before we connect.
			window.setTimeout(resolve, 1200);
		});
	}

	private killEchoCapture() {
		if (this.echoCaptureProc) {
			try {
				this.echoCaptureProc.kill();
			} catch {
				/* noop */
			}
			this.echoCaptureProc = null;
		}
	}

	/** True if the macOS default OUTPUT looks like headphones/AirPods. */
	private async isHeadphoneOutput(): Promise<boolean> {
		try {
			const out = await this.sh("system_profiler SPAudioDataType");
			const lines = out.split("\n");
			const idx = lines.findIndex((l) => /Default Output Device:\s*Yes/.test(l));
			if (idx < 0) return false;
			for (let i = idx - 1; i >= 0; i--) {
				const m = lines[i].match(/^\s+(\S.*):\s*$/); // device header ends with ":"
				if (m) {
					const name = m[1].toLowerCase();
					if (/speaker|built-?in|macbook|display|monitor/.test(name)) return false;
					if (/airpod|headphone|buds|beats|earphone|wh-|wf-|momentum|sony|bose/.test(name))
						return true;
					return false; // unknown device → mic-only (safe)
				}
			}
		} catch {
			/* fall through */
		}
		return false;
	}

	private sh(cmd: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const proc = spawn("bash", ["-c", cmd]);
			let out = "";
			proc.stdout.on("data", (d: Buffer) => (out += d.toString()));
			proc.on("error", reject);
			proc.on("close", () => resolve(out));
		});
	}

	/** 2nd Azure recognizer fed by the EchoCapture helper (system audio) over ws. */
	private async startAzureSystemWs() {
		const env = await this.readEnv();
		const key = env.AZURE_SPEECH_KEY;
		const region = env.AZURE_SPEECH_REGION || "eastus";
		if (!key) return;

		const speechConfig = SpeechSDK.SpeechConfig.fromSubscription(key, region);
		speechConfig.setProperty(
			SpeechSDK.PropertyId.SpeechServiceConnection_LanguageIdMode,
			"Continuous",
		);
		const auto = SpeechSDK.AutoDetectSourceLanguageConfig.fromLanguages(["en-US", "zh-CN"]);
		const fmt = SpeechSDK.AudioStreamFormat.getWaveFormatPCM(STREAM_SAMPLE_RATE, 16, 1);
		const push = SpeechSDK.AudioInputStream.createPushStream(fmt);
		this.azureSysPush = push;
		const audioConfig = SpeechSDK.AudioConfig.fromStreamInput(push);

		// Connect to EchoCapture; if it's not running, just skip system audio.
		const ws = new WebSocket(this.settings.systemWsUrl);
		ws.binaryType = "arraybuffer";
		this.sysWs = ws;
		ws.onmessage = (ev) => {
			if (ev.data instanceof ArrayBuffer) this.azureSysPush?.write(ev.data);
		};
		await new Promise<void>((resolve) => {
			const to = window.setTimeout(() => {
				new Notice("Echo: EchoCapture not reachable — system audio off");
				resolve();
			}, 3000);
			ws.onopen = () => {
				window.clearTimeout(to);
				new Notice("Echo: connected to EchoCapture (system audio)");
				resolve();
			};
			ws.addEventListener("error", () => {
				window.clearTimeout(to);
				resolve();
			});
		});

		this.azureSysRecognizer = await this.startAzureRec(
			speechConfig,
			auto,
			audioConfig,
			"🔊",
			false,
		);
	}

	private stopAzureSystem() {
		if (this.sysWs) {
			try {
				this.sysWs.close();
			} catch {
				/* noop */
			}
			this.sysWs = null;
		}
		if (this.azureSysRecognizer) {
			const r = this.azureSysRecognizer;
			this.azureSysRecognizer = null;
			this.stopRec(r);
		}
		if (this.azureSysPush) {
			try {
				this.azureSysPush.close();
			} catch {
				/* noop */
			}
			this.azureSysPush = null;
		}
	}

	/** Mix-stream → 16k Int16 PCM → Azure push stream. */
	private async pumpMixedToPush(push: SpeechSDK.PushAudioInputStream) {
		if (!this.mediaStream) return;
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.azureCtx = ctx;
		const url = URL.createObjectURL(
			new Blob([PCM_WORKLET], { type: "application/javascript" }),
		);
		try {
			await ctx.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}
		const src = ctx.createMediaStreamSource(this.mediaStream);
		const node = new AudioWorkletNode(ctx, "echo-pcm");
		node.port.onmessage = (e: MessageEvent) => {
			this.azurePush?.write(e.data as ArrayBuffer);
		};
		src.connect(node);
		node.connect(ctx.destination);
	}

	private stopAzure() {
		if (this.azurePush) {
			try {
				this.azurePush.close();
			} catch {
				/* noop */
			}
			this.azurePush = null;
		}
		if (this.azureCtx) {
			void this.azureCtx.close().catch(() => undefined);
			this.azureCtx = null;
		}
		const rec = this.azureRecognizer;
		if (!rec) return;
		this.azureRecognizer = null;
		this.stopRec(rec);
	}

	private stopRec(rec: SpeechSDK.SpeechRecognizer | SpeechSDK.ConversationTranscriber) {
		try {
			if ("stopTranscribingAsync" in rec) {
				rec.stopTranscribingAsync(
					() => rec.close(),
					() => rec.close(),
				);
			} else {
				rec.stopContinuousRecognitionAsync(
					() => rec.close(),
					() => rec.close(),
				);
			}
		} catch {
			/* noop */
		}
	}

	private async openStream() {
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.audioCtx = ctx;
		const url = URL.createObjectURL(
			new Blob([PCM_WORKLET], { type: "application/javascript" }),
		);
		try {
			await ctx.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}

		const ws = new WebSocket(this.settings.sttStreamUrl);
		ws.binaryType = "arraybuffer";
		this.ws = ws;
		ws.onmessage = (ev) => this.onStreamMessage(ev);
		ws.onclose = () => {
			if (this.ws === ws && this.isRecording) this.onLiveError(new Error("The speech WebSocket closed."));
		};

		await new Promise<void>((resolve, reject) => {
			const to = window.setTimeout(() => reject(new Error("ws timeout")), 5000);
			ws.onopen = () => {
				window.clearTimeout(to);
				resolve();
			};
			ws.addEventListener("error", () => {
				window.clearTimeout(to);
				reject(new Error("ws connect failed"));
			});
		});

		// Select the streaming model (e.g. "azure", "whisper-large-v3-turbo",
		// "sensevoice") before any audio frames are sent.
		if (this.settings.streamModel) {
			ws.send(JSON.stringify({ model: this.settings.streamModel }));
		}

		const src = ctx.createMediaStreamSource(this.mediaStream as MediaStream);
		const node = new AudioWorkletNode(ctx, "echo-pcm");
		node.port.onmessage = (e: MessageEvent) => {
			if (this.ws && this.ws.readyState === WebSocket.OPEN) {
				this.ws.send(e.data as ArrayBuffer);
			}
		};
		src.connect(node);
		node.connect(ctx.destination); // silent (worklet writes no output)
		this.srcNode = src;
		this.workletNode = node;
	}

	private onStreamMessage(event: MessageEvent) {
		let data: { text?: string; is_final?: boolean };
		try {
			data = JSON.parse(typeof event.data === "string" ? event.data : "");
		} catch {
			return;
		}
		const text = data.text?.trim();
		if (!text) return;
		if (data.is_final) this.onAzureFinal(text, "");
		else {
			this.partial = text;
			this.renderStatus();
		}
	}

	private onCues(cues: Cue[]) {
		if (this.disposed || !this.liveNote || !cues.length) return;
		this.finals.push(...cues);
		this.partial = "";
		this.queuedTranslations.push(...cues);
		this.checkpointLive();
		if (this.translationTimer === null) {
			this.translationTimer = window.setTimeout(() => this.flushTranslations(), 400);
		}
		this.renderStatus();
	}

	private checkpointLive() {
		const note = this.liveNote;
		if (!note) return;
		this.captionWrites = this.captionWrites.then(async () => {
			await this.writeSection(note, "Transcript", noteCaptions(this.finals));
		}).catch(error => this.onLiveError(error));
	}

	private flushTranslations() {
		if (this.translationTimer !== null) window.clearTimeout(this.translationTimer);
		this.translationTimer = null;
		this.translations = this.translations.then(async () => {
			while (this.queuedTranslations.length && !this.disposed) {
				const cues = this.queuedTranslations.splice(0, 10);
				try {
					await this.translate(cues, 18000);
					this.translationWarning = "";
					this.checkpointLive();
					this.updateView(true);
				} catch (error) {
					this.translationWarning = "Live translation delayed. " + this.msg(error);
					this.queuedTranslations = [];
					this.updateView(true);
				}
			}
		});
	}

	private async finishRealtime() {
		if (this.liveSpeech) {
			await this.liveSpeech.finish();
			this.liveSpeech = null;
		} else if (this.azureRecognizer) {
			this.stopAzure();
			await this.delay(900);
		} else if (this.ws?.readyState === WebSocket.OPEN) {
			try {
				this.ws.send("END");
				await this.delay(2500);
			} catch (error) {
				this.onLiveError(error);
			}
		}
		this.teardownRealtime();
		this.partial = "";
		this.flushTranslations();
		await this.translations;
		await this.captionWrites;
	}

	chooseMedia() {
		if (this.busy || this.isRecording || this.disposed) return;
		const input = document.createElement("input");
		input.type = "file";
		input.accept = MEDIA_FORMATS.split(",").map(extension => "." + extension).join(",");
		input.addEventListener("change", () => {
			const file = input.files?.[0];
			if (file) void this.runTask(() => this.importMedia(file));
		}, { once: true });
		input.click();
	}

	private async importMedia(file: File) {
		if (this.isRecording) return;
		if (!file.size || !isMedia(file.name)) throw new Error("Choose a supported audio or video file.");
		this.resetCaptions();
		this.phase = "importing";
		this.updateView(true);
		const name = this.meetingName();
		await this.ensureFolder(this.settings.audioFolder);
		const ext = file.name.split(".").pop()?.toLowerCase();
		const path = normalizePath(this.settings.audioFolder + "/" + name + "." + ext);
		const media = await this.app.vault.createBinary(path, new ArrayBuffer(0));
		try {
			const size = 4 * 1024 * 1024;
			for (let position = 0; position < file.size; position += size) {
				this.lifetime.signal.throwIfAborted();
				await this.appendMedia(media, await file.slice(position, position + size).arrayBuffer());
				this.progress = Math.min(100, Math.round(100 * (position + size) / file.size)) + "%";
				this.updateView();
			}
		} catch (error) {
			await this.app.vault.delete(media);
			throw error;
		}
		const note = await this.createMeetingNote(media, name, file.name);
		await this.process(note, media);
	}

	private async importVaultMedia(media: TFile) {
		if (this.isRecording) return;
		await this.runTask(async () => {
			this.resetCaptions();
			const note = await this.createMeetingNote(media, this.meetingName(), media.name);
			await this.process(note, media);
		});
	}

	private async appendMedia(file: TFile, data: ArrayBuffer) {
		const vault = this.app.vault;
		if (typeof vault.appendBinary === "function") {
			await vault.appendBinary(file, data);
			return;
		}
		const adapter = vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) throw new Error("Recording requires a desktop file-system vault.");
		await fsp.appendFile(adapter.getFullPath(file.path), Buffer.from(data));
	}

	private async processActiveNote() {
		if (this.isRecording || this.busy) return;
		const file = this.app.workspace.getActiveFile();
		if (!file) {
			new Notice("Select a meeting note, audio file, or video file.");
			return;
		}
		if (isMedia(file.name)) {
			await this.importVaultMedia(file);
			return;
		}
		await this.runTask(async () => {
			this.resetCaptions();
			await this.process(file, await this.mediaFromNote(file));
		});
	}

	private async process(note: TFile, media: TFile, fallback: Cue[] = []) {
		this.lastNote = note;
		this.phase = "transcribing";
		this.progress = media.name;
		this.updateView(true);
		const cues: Cue[] = [];
		try {
			await this.transcribeMedia(media, cues);
		} catch (error) {
			if (this.disposed) throw error;
			this.liveWarning = "File transcription stopped. " + this.msg(error);
			if (fallback.length) {
				await this.finishReport(note, fallback);
				return;
			}
			if (cues.length) {
				this.finals = cues;
				await this.saveCaptions(note, cues);
			}
			throw error;
		}
		if (!cues.length && fallback.length) {
			this.liveWarning = "File transcription returned no speech. The report uses live captions.";
			await this.finishReport(note, fallback);
			return;
		}
		await this.finishReport(note, cues);
	}

	private async transcribeMedia(media: TFile, cues: Cue[]) {
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) throw new Error("Meeting media requires a desktop file-system vault.");
		const s = this.settings;
		const model = s.sttProvider === "device" ? s.whisperFileModel :
			s.sttProvider === "openai" ? s.openaiModel : s.sttModel;
		const args = [adapter.getFullPath(media.path), "--provider", s.sttProvider, "--model", model];
		if (s.sttProvider === "local") args.push("--endpoint", s.sttUrl);
		await runPython(this.pythonCommand("echo_pipeline.py", await this.readEnv()), args, this.lifetime.signal, "", event => {
			if (event.cues) cues.push(...event.cues);
			if (event.processed !== undefined) {
				this.progress = fmtSec(Math.floor(event.processed)) + " processed";
				this.updateView();
			}
		});
	}

	private async finishReport(note: TFile, cues: Cue[]) {
		cues.sort((a, b) => a.start - b.start);
		this.finals = cues;
		if (!cues.length) {
			this.phase = "done";
			this.progress = "No speech detected";
			await this.writeSection(note, "Transcript", "_No speech detected._");
			await this.writeReport(note, "_No speech detected._");
			return;
		}
		await this.saveCaptions(note, cues);
		const pending = cues.filter(cue => !cue.translation);
		this.translationWarning = "";
		this.phase = "translating";
		for (let offset = 0; offset < pending.length; offset += 16) {
			const batch = pending.slice(offset, offset + 16);
			this.progress = (offset + 1) + "–" + (offset + batch.length) + " of " + pending.length + " captions";
			this.updateView(true);
			try {
				await this.translate(batch, 55000);
			} catch (error) {
				this.translationWarning = "Translation incomplete. " + this.msg(error);
				break;
			}
		}
		await this.saveCaptions(note, cues);

		this.phase = "summarizing";
		this.progress = "Writing report";
		this.updateView(true);
		await this.writeReport(note, await this.runText([
			"--model", this.settings.summaryModel, "--language", this.settings.reportLanguage,
		], transcript(cues), 20 * 60 * 1000));
		this.phase = "done";
		this.progress = this.translationWarning ? "Report saved with partial subtitles" : "Report and captions saved";
	}

	private translate(cues: Cue[], timeout: number) {
		const s = this.settings;
		return translateCues(cues, (args, input) => this.runText(args, input, timeout),
			s.translationModel, s.languageA, s.languageB);
	}

	private async runText(args: string[], input: string, timeout: number) {
		const control = new AbortController();
		const abort = () => control.abort(this.lifetime.signal.reason);
		const timer = window.setTimeout(() => control.abort(new Error("Text model request timed out.")), timeout);
		this.lifetime.signal.addEventListener("abort", abort, { once: true });
		if (this.lifetime.signal.aborted) abort();
		try {
			const command = this.pythonCommand("echo_summarize.py", await this.readEnv());
			// Older custom summary scripts remain usable for report generation.
			if (!args.includes("--translate") && this.settings.scriptPath) {
				command.script = this.settings.scriptPath;
				args = args.slice(0, 2);
			}
			return await runPython(command, args, control.signal, input);
		} finally {
			window.clearTimeout(timer);
			this.lifetime.signal.removeEventListener("abort", abort);
		}
	}

	private pythonCommand(script: string, env: NodeJS.ProcessEnv): PythonCommand {
		const bundled = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
		return {
			executable: this.settings.pythonPath || pathJoin(this.pluginDir(), "py", ".venv", bundled),
			script: pathJoin(this.pluginDir(), "py", script),
			env,
		};
	}

	private envFile(): string {
		const adapter = this.app.vault.adapter;
		return this.settings.envPath || pathJoin(adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "", "env.sh");
	}

	private meetingName(): string {
		const prefix = this.settings.filePrefix.replace(/[^\p{L}\p{N}_-]+/gu, "-").slice(0, 40) || "meeting";
		return moment().format("YYYY-MM-DD-HHmmss") + "-" + prefix + "-" + randomUUID().slice(0, 6);
	}

	private async createMeetingNote(media: TFile, name: string, title?: string): Promise<TFile> {
		await this.ensureFolder(this.settings.noteFolder);
		const now = moment();
		const clean = title?.replace(/[\r\n<>#\[\]]/g, " ").trim();
		const content = [
			"---", "type: meeting", "created: " + now.format(), "tags: [meeting]", "source: echo-meeting", "---", "",
			"# " + (clean || ("Meeting · " + now.format("YYYY-MM-DD HH:mm"))), "",
			"## Recording", "![[" + media.path + "]]", "",
			"## Transcript", "_Pending._", "",
			"## Meeting report", "_Pending._", "",
		].join("\n");
		const path = normalizePath(this.settings.noteFolder + "/" + name + ".md");
		const note = await this.app.vault.create(path, content);
		this.lastNote = note;
		return note;
	}

	private captionsPath(note: TFile): string {
		return note.path.replace(/\.md$/i, ".vtt");
	}

	private async saveCaptions(note: TFile, cues: Cue[]) {
		const file = this.captionsPath(note);
		await this.app.vault.adapter.write(file, vtt(cues));
		await this.writeSection(note, "Transcript", noteCaptions(cues) + "\n\n[[" + file + "|WebVTT captions]]");
	}

	private async writeReport(note: TFile, report: string) {
		await this.app.vault.process(note, content => {
			const heading = /^## Summary\s*$/m.test(content) && !/^## Meeting report\s*$/m.test(content)
				? "Summary" : "Meeting report";
			const safe = report.replace(/^#{1,2}\s+/gm, "### ").replace(/!\[/g, "\\![")
				.replace(/</g, "&lt;").replace(/>/g, "&gt;");
			return this.replaceSection(content, heading, safe);
		});
	}

	private async writeSection(note: TFile, heading: string, body: string) {
		await this.app.vault.process(note, content => this.replaceSection(content, heading, body));
	}

	private replaceSection(content: string, heading: string, body: string): string {
		const lines = content.split(/\r?\n/);
		const start = lines.findIndex(line => line.trim() === "## " + heading);
		if (start < 0) return content.trimEnd() + "\n\n## " + heading + "\n" + body + "\n";
		const next = lines.findIndex((line, index) => index > start && /^#{1,2} /.test(line));
		return [...lines.slice(0, start + 1), body, "", ...(next < 0 ? [] : lines.slice(next))].join("\n");
	}

	private async mediaFromNote(note: TFile): Promise<TFile> {
		const match = (await this.app.vault.read(note)).match(MEDIA_EMBED);
		if (!match) throw new Error("This note has no audio or video embed.");
		const media = this.app.metadataCache.getFirstLinkpathDest(match[1], note.path)
			?? this.app.vault.getAbstractFileByPath(normalizePath(match[1]));
		if (!(media instanceof TFile)) throw new Error("Meeting file could not be found: " + match[1]);
		return media;
	}

	async playLastMeeting(note = this.lastNote) {
		try {
			if (!note) throw new Error("Open a meeting note first.");
			const media = await this.mediaFromNote(note);
			const path = this.captionsPath(note);
			const adapter = this.app.vault.adapter;
			const captions = await adapter.exists(path) ? await adapter.read(path) : "";
			new MeetingPlayback(this.app, this.app.vault.getResourcePath(media), captions).open();
		} catch (error) {
			new Notice(this.msg(error));
		}
	}

	/* -------------------------------------------------------------- */
	/* Teardown + misc helpers                                        */
	/* -------------------------------------------------------------- */

	private stopAudioGraph() {
		try {
			this.workletNode?.disconnect();
			this.srcNode?.disconnect();
		} catch {
			/* noop */
		}
	}

	private teardownRealtime() {
		this.liveSpeech?.close();
		this.liveSpeech = null;
		this.stopAzure();
		this.stopAzureSystem();
		this.killEchoCapture();
		this.stopAudioGraph();
		this.workletNode = null;
		this.srcNode = null;
		if (this.audioCtx) {
			void this.audioCtx.close().catch(() => undefined);
			this.audioCtx = null;
		}
		if (this.ws) {
			try {
				this.ws.close();
			} catch {
				/* noop */
			}
			this.ws = null;
		}
	}

	/**
	 * Open the mic, and if a system device is configured, open it too and MIX
	 * both into one stream via Web Audio (so Echo hears you + the meeting).
	 * Single-source (mic only) returns the raw mic stream unchanged.
	 */
	private async buildInputStream(): Promise<MediaStream> {
		const micAudio: MediaTrackConstraints | boolean = this.settings.inputDeviceId
			? { deviceId: { exact: this.settings.inputDeviceId } }
			: true;
		this.micStream = await navigator.mediaDevices.getUserMedia({ audio: micAudio });

		if (!this.settings.systemDeviceId) {
			return this.micStream; // single source — unchanged behavior
		}

		// Dual source: mic + system, summed into one node.
		this.sysStream = await navigator.mediaDevices.getUserMedia({
			audio: { deviceId: { exact: this.settings.systemDeviceId } },
		});
		const ctx = new AudioContext({ sampleRate: STREAM_SAMPLE_RATE });
		this.mixCtx = ctx;
		const gain = ctx.createGain();
		gain.gain.value = .5;
		ctx.createMediaStreamSource(this.micStream).connect(gain);
		ctx.createMediaStreamSource(this.sysStream).connect(gain);
		const dest = ctx.createMediaStreamDestination();
		gain.connect(dest);
		await ctx.resume();
		return dest.stream;
	}

	private teardownStream() {
		this.mediaStream?.getTracks().forEach((t) => t.stop());
		this.micStream?.getTracks().forEach((t) => t.stop());
		this.sysStream?.getTracks().forEach((t) => t.stop());
		this.mediaStream = null;
		this.micStream = null;
		this.sysStream = null;
		if (this.mixCtx) {
			void this.mixCtx.close().catch(() => undefined);
			this.mixCtx = null;
		}
		this.recorder = null;
	}

	private delay(ms: number): Promise<void> {
		return new Promise((r) => window.setTimeout(r, ms));
	}

	private pluginDir(): string {
		const adapter = this.app.vault.adapter;
		const base = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
		return `${base}/${this.manifest.dir ?? ".obsidian/plugins/echo-meeting"}`;
	}

	private msg(err: unknown): string {
		return err instanceof Error ? err.message : String(err);
	}

	private pickMimeType(): string | null {
		const prefs = [
			"audio/webm;codecs=opus",
			"audio/webm",
			"audio/ogg;codecs=opus",
			"audio/mp4",
		];
		for (const m of prefs) {
			if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
		}
		return null;
	}

	private extFor(mime: string): string {
		if (mime.includes("webm")) return "webm";
		if (mime.includes("ogg")) return "ogg";
		if (mime.includes("mp4")) return "m4a";
		return "bin";
	}

	private async ensureFolder(folder: string) {
		const path = normalizePath(folder);
		if (!path || path === "/") return;
		if (this.app.vault.getAbstractFileByPath(path)) return;
		await this.app.vault.createFolder(path).catch(() => undefined);
	}

	private startTimer() {
		this.stopTimer();
		this.timerId = window.setInterval(() => this.renderStatus(), 1000);
	}

	private stopTimer() {
		if (this.timerId !== null) {
			window.clearInterval(this.timerId);
			this.timerId = null;
		}
	}

	private renderStatus(force = false) {
		this.updateView(force);
		if (!this.statusEl) return;
		if (!this.isRecording) {
			this.statusEl.setText("");
			return;
		}
		const sec = Math.round((Date.now() - this.startedAt) / 1000);
		let txt = `🔴 REC ${this.fmtDuration(sec)}`;
		if (this.activeMode === "realtime" && this.partial) {
			const p = this.partial.slice(-40);
			txt += `  …${p}`;
		}
		this.statusEl.setText(txt);
	}

	private fmtDuration(totalSec: number): string {
		const m = Math.floor(totalSec / 60);
		const s = totalSec % 60;
		return `${m}:${s.toString().padStart(2, "0")}`;
	}

	async loadSettings() {
		const saved = await this.loadData() as Partial<EchoSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
		if ((await this.readEnv()).OPENAI_API_KEY) {
			if (!saved?.sttProvider) this.settings.sttProvider = "openai";
			if (!saved?.streamModel) this.settings.streamModel = "openai";
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

/* ------------------------------------------------------------------ */
/* Settings tab                                                        */
/* ------------------------------------------------------------------ */

class EchoSettingTab extends PluginSettingTab {
	plugin: EchoMeetingPlugin;

	constructor(app: App, plugin: EchoMeetingPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private text(
		name: string,
		desc: string,
		placeholder: string,
		get: () => string,
		set: (v: string) => void,
	) {
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(desc)
			.addText((t) =>
				t
					.setPlaceholder(placeholder)
					.setValue(get())
					.onChange(async (v) => {
						set(v.trim());
						await this.plugin.saveSettings();
					}),
			);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;

		new Setting(containerEl)
			.setName("Mode")
			.setDesc("Live displays bilingual captions while recording. Record only processes audio when you stop.")
			.addDropdown((d) =>
				d
					.addOption("batch", "Record only")
					.addOption("realtime", "Live bilingual captions")
					.setValue(s.mode)
					.onChange(async (v) => {
						s.mode = v as Mode;
						await this.plugin.saveSettings();
					}),
			);

		// Input device picker — choose the mic, or a virtual/aggregate device
		// (e.g. BlackHole "Meeting Input") to capture online-meeting audio.
		new Setting(containerEl)
			.setName("Input device")
			.setDesc("Audio input to capture. Pick your mic, or an Aggregate Device (BlackHole) to grab online-meeting audio. Blank = system default.")
			.addDropdown((d) => {
				d.addOption("", "Default input");
				d.setValue(s.inputDeviceId);
				d.onChange(async (v) => {
					s.inputDeviceId = v;
					await this.plugin.saveSettings();
				});
				// Populate async (labels need mic permission, already granted).
				void navigator.mediaDevices
					.enumerateDevices()
					.then((devs) => {
						for (const dev of devs) {
							if (dev.kind === "audioinput") {
								d.addOption(dev.deviceId, dev.label || dev.deviceId.slice(0, 12));
							}
						}
						d.setValue(s.inputDeviceId);
					})
					.catch(() => undefined);
			});

		new Setting(containerEl)
			.setName("System audio (2nd source)")
			.setDesc("Optional. Pick BlackHole to MIX system/meeting audio with your mic, so Echo hears both sides. None = mic only.")
			.addDropdown((d) => {
				d.addOption("", "None (mic only)");
				d.setValue(s.systemDeviceId);
				d.onChange(async (v) => {
					s.systemDeviceId = v;
					await this.plugin.saveSettings();
				});
				void navigator.mediaDevices
					.enumerateDevices()
					.then((devs) => {
						for (const dev of devs) {
							if (dev.kind === "audioinput") {
								d.addOption(dev.deviceId, dev.label || dev.deviceId.slice(0, 12));
							}
						}
						d.setValue(s.systemDeviceId);
					})
					.catch(() => undefined);
			});

		containerEl.createEl("h3", { text: "Storage" });
		this.text("Note folder", "Where the meeting .md note is written.", "1-EVENT-SPACE/Meeting", () => s.noteFolder, (v) => (s.noteFolder = v));
		this.text("Audio folder", "Where the recorded audio file is written.", "_WorkSpace/AssetStore/Recordings", () => s.audioFolder, (v) => (s.audioFolder = v));
		this.text("File name prefix", "Used in file names: YYYY-MM-DD-HHmm-<prefix>.", "meeting", () => s.filePrefix, (v) => (s.filePrefix = v || "meeting"));

		containerEl.createEl("h3", { text: "Transcription (STT)" });
		new Setting(containerEl)
			.setName("Whole-file provider")
			.setDesc("OpenAI (cloud, key from env.sh) or your local server (free/private). Realtime WS always uses the local stream endpoint.")
			.addDropdown((d) =>
				d
					.addOption("device", "On-device Whisper")
					.addOption("openai", "OpenAI file transcription")
					.addOption("local", "Compatible transcription server")
					.setValue(s.sttProvider)
					.onChange(async (v) => {
						s.sttProvider = v as EchoSettings["sttProvider"];
						await this.plugin.saveSettings();
					}),
			);
		this.text("On-device file model", "Whisper model for recordings and video playback. Use large-v3 for a slower full-size model.", "large-v3-turbo", () => s.whisperFileModel, v => { s.whisperFileModel = v || "large-v3-turbo"; });
		this.text("OpenAI file model", "Uses OPENAI_API_KEY.", "gpt-transcribe", () => s.openaiModel, v => { s.openaiModel = v || "gpt-transcribe"; });
		this.text("Credentials file", "Optional KEY=value file override. On Windows, Echo also reads the user profile credentials file.", "<vault>/env.sh", () => s.envPath, v => { s.envPath = v; });
		this.text("Compatible HTTP endpoint", "OpenAI-compatible transcription endpoint.", "http://127.0.0.1:8000/v1/audio/transcriptions", () => s.sttUrl, v => { s.sttUrl = v; });
		this.text("Compatible file model", "Model name sent to the configured server.", "whisper-1", () => s.sttModel, v => { s.sttModel = v || "whisper-1"; });

		new Setting(containerEl).setName("Live speech provider")
			.setDesc("OpenAI Realtime requires OPENAI_API_KEY. On-device Whisper uses a downloaded model.")
			.addDropdown(dropdown => {
				dropdown.addOption("on-device", "On-device Whisper")
					.addOption("openai", "OpenAI Realtime")
					.addOption("azure-direct", "Azure Speech")
					.addOption("compatible", "Compatible WebSocket")
					.setValue(["on-device", "openai", "azure-direct"].includes(s.streamModel) ? s.streamModel : "compatible")
					.onChange(async value => {
						s.streamModel = value === "compatible" ? "whisper-large-v3-turbo" : value;
						await this.plugin.saveSettings();
						this.display();
					});
			});
		if (s.streamModel === "on-device") {
			this.text("On-device live model", "Small is tuned for CPU latency. Use a larger model if your device can keep up.", "small", () => s.whisperLiveModel, v => { s.whisperLiveModel = v || "small"; });
		} else if (s.streamModel === "openai") {
			this.text("OpenAI live model", "Transcription-only Realtime model.", "gpt-live-transcribe", () => s.openaiLiveModel, v => { s.openaiLiveModel = v || "gpt-live-transcribe"; });
		} else if (s.streamModel !== "azure-direct") {
			this.text("Compatible WebSocket endpoint", "The server returns text and is_final.", "ws://127.0.0.1:8000/v1/audio/stream", () => s.sttStreamUrl, v => { s.sttStreamUrl = v; });
			this.text("Compatible live model", "Model sent to the configured WebSocket server.", "whisper-large-v3-turbo", () => s.streamModel, v => { s.streamModel = v || "whisper-large-v3-turbo"; });
		}

		new Setting(containerEl)
			.setName("System audio via EchoCapture (real-time, no BlackHole)")
			.setDesc("Capture the far-end (Teams/Zoom) with the native EchoCapture helper over WebSocket. Transcribed as a 2nd speaker (🔊). Run EchoCapture first.")
			.addToggle((t) =>
				t.setValue(s.systemViaWs).onChange(async (v) => {
					s.systemViaWs = v;
					await this.plugin.saveSettings();
				}),
			);
		this.text("EchoCapture WebSocket", "Address the EchoCapture helper streams on.", "ws://127.0.0.1:9123", () => s.systemWsUrl, (v) => (s.systemWsUrl = v || "ws://127.0.0.1:9123"));

		new Setting(containerEl)
			.setName("Auto-start EchoCapture (no terminal)")
			.setDesc("The plugin launches/kills the EchoCapture helper itself when system audio is used.")
			.addToggle((t) =>
				t.setValue(s.autoEchoCapture).onChange(async (v) => {
					s.autoEchoCapture = v;
					await this.plugin.saveSettings();
				}),
			);
		this.text("EchoCapture path", "Blank = ~/Desktop/EchoCapture/EchoCapture.app/Contents/MacOS/echo-capture", DEFAULT_ECHO_BIN, () => s.echoCapturePath, (v) => (s.echoCapturePath = v));

		new Setting(containerEl)
			.setName("Auto by output device (🎧 → EchoCapture, 🔈 → mic-only)")
			.setDesc("Detect headphones vs speakers on Start: headphones → capture the far end via EchoCapture; speakers → mic only (it already hears the room).")
			.addToggle((t) =>
				t.setValue(s.autoByOutput).onChange(async (v) => {
					s.autoByOutput = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Speaker diarization (split S1/S2…)")
			.setDesc("Azure tells different people apart within each channel (🎙️ S1 / S2, 🔊 S1 / S2). Realtime mode only.")
			.addToggle((t) =>
				t.setValue(s.diarize).onChange(async (v) => {
					s.diarize = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Re-transcribe after realtime")
			.setDesc("Use the selected file model to refine captions from saved audio when you stop.")
			.addToggle((t) =>
				t.setValue(s.reTranscribe).onChange(async (v) => {
					s.reTranscribe = v;
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Auto-process after batch recording")
			.setDesc("Record-only mode automatically processes the saved file when you stop.")
			.addToggle((t) =>
				t.setValue(s.autoProcess).onChange(async (v) => {
					s.autoProcess = v;
					await this.plugin.saveSettings();
				}),
			);

		containerEl.createEl("h3", { text: "Translation and reports" });
		this.text("Caption language A", "Speech in language B and other languages is translated into this language.", "Simplified Chinese", () => s.languageA, v => { s.languageA = v || "Simplified Chinese"; });
		this.text("Caption language B", "Speech in language A is translated into this language.", "English", () => s.languageB, v => { s.languageB = v || "English"; });
		this.text("Translation model", "A low-latency text model. The codex/ prefix uses your local Codex sign-in.", "codex/gpt-6-luna", () => s.translationModel, v => { s.translationModel = v || "codex/gpt-6-luna"; });
		this.text("Report model", "The codex/ prefix uses your local Codex sign-in. Existing Claude model names also work.", "codex/gpt-6.2-sol", () => s.summaryModel, v => { s.summaryModel = v || "codex/gpt-6.2-sol"; });
		this.text("Report language", "Language used in the meeting report.", "Simplified Chinese", () => s.reportLanguage, v => { s.reportLanguage = v || "Simplified Chinese"; });

		containerEl.createEl("h3", { text: "Advanced (optional overrides)" });
		this.text("Python path", "Blank = bundled venv.", "<plugin>/py/.venv/bin/python", () => s.pythonPath, (v) => (s.pythonPath = v));
		this.text("Summarizer script", "Blank = bundled echo_summarize.py.", "<plugin>/py/echo_summarize.py", () => s.scriptPath, (v) => (s.scriptPath = v));
	}
}

/* ------------------------------------------------------------------ */
/* Sidebar panel                                                       */
/* ------------------------------------------------------------------ */

const PHASE_LABEL: Record<Phase, string> = {
	idle: "Ready",
	starting: "Opening audio input",
	recording: "Recording",
	importing: "Importing media",
	transcribing: "Transcribing",
	translating: "Translating",
	summarizing: "Writing meeting report",
	done: "Complete",
	error: "Processing stopped",
};

function fmtSec(total: number): string {
	const h = Math.floor(total / 3600).toString();
	const m = (Math.floor(total / 60) % 60).toString().padStart(2, "0");
	const s = (total % 60).toString().padStart(2, "0");
	return (total >= 3600 ? h + ":" : "") + m + ":" + s;
}

class EchoMeetingView extends ItemView {
	constructor(leaf: WorkspaceLeaf, private plugin: EchoMeetingPlugin) { super(leaf); }
	getViewType() { return VIEW_TYPE_ECHO; }
	getDisplayText() { return "Echo Meeting"; }
	getIcon() { return ECHO_ICON; }
	async onOpen() { this.render(); }

	render() {
		const state = this.plugin.panelSnapshot();
		const panel = this.contentEl;
		const previous = panel.querySelector(".echo-transcript");
		const follow = !previous || previous.scrollHeight - previous.scrollTop - previous.clientHeight < 32;
		const scroll = previous?.scrollTop ?? 0;
		panel.empty();
		panel.addClass("echo-panel");

		panel.createEl("h3", { text: "Echo Meeting" });
		const status = PHASE_LABEL[state.phase] + (state.recording ? " · " + fmtSec(state.seconds) : "");
		panel.createDiv({ text: status, cls: "echo-status" });
		if (state.progress) panel.createDiv({ text: state.progress, cls: "echo-progress" });
		if (state.warning) panel.createDiv({ text: state.warning, cls: "echo-warning" });

		const actions = panel.createDiv({ cls: "echo-actions" });
		const record = actions.createEl("button", { text: state.recording ? "Stop recording" : "Start recording", cls: "mod-cta" });
		record.disabled = state.busy;
		record.onclick = () => void this.plugin.toggleRecording();
		const importFile = actions.createEl("button", { text: "Import recording" });
		importFile.disabled = state.busy || state.recording;
		importFile.onclick = () => this.plugin.chooseMedia();

		panel.createEl("h4", { text: "Captions", cls: "echo-label" });
		panel.createDiv({ text: state.languages.join(" / ") + " · " + state.model, cls: "echo-progress" });
		const captions = panel.createDiv({ cls: "echo-transcript" });
		if (!state.captions.length && !state.partial) {
			captions.createDiv({ text: state.recording ? "Listening…" : "Captions will appear here.", cls: "echo-muted" });
		}
		for (const cue of state.captions) {
			const row = captions.createDiv({ cls: "echo-cue" });
			row.createDiv({ text: fmtSec(Math.floor(cue.start)) + (cue.speaker ? " · " + cue.speaker : ""), cls: "echo-time" });
			row.createDiv({ text: cue.text, cls: "echo-original" });
			row.createDiv({ text: cue.translation ?? (state.recording ? "Translating…" : "Translation pending"), cls: "echo-translation" });
		}
		if (state.partial) captions.createDiv({ text: state.partial, cls: "echo-muted" });
		captions.scrollTop = follow ? captions.scrollHeight : scroll;

		const notePath = state.notePath;
		if (notePath) {
			const links = panel.createDiv({ cls: "echo-actions echo-links" });
			links.createEl("button", { text: "Open meeting note" }).onclick = () => {
				const file = this.app.vault.getAbstractFileByPath(notePath);
				if (file instanceof TFile) void this.app.workspace.getLeaf(false).openFile(file);
			};
			const play = links.createEl("button", { text: "Play with captions" });
			play.disabled = state.recording;
			play.onclick = () => void this.plugin.playLastMeeting();
		}
	}
}

class MeetingPlayback extends Modal {
	private sourceUrl = "";
	private element: HTMLVideoElement | null = null;

	constructor(app: App, private mediaUrl: string, private captions: string) { super(app); }

	onOpen() {
		this.setTitle("Meeting playback");
		this.modalEl.addClass("echo-player");
		const video = this.contentEl.createEl("video", { cls: "echo-video" });
		this.element = video;
		video.controls = true;
		video.preload = "metadata";
		video.src = this.mediaUrl;
		const subtitle = this.contentEl.createDiv({ cls: "echo-player-caption", attr: { "aria-live": "polite" } });
		video.onerror = () => subtitle.setText("This media codec could not be played by Obsidian. The transcript and WebVTT are in the meeting note.");
		if (this.captions) {
			this.sourceUrl = URL.createObjectURL(new Blob([this.captions], { type: "text/vtt" }));
			const track = video.createEl("track");
			track.kind = "subtitles";
			track.src = this.sourceUrl;
			track.track.mode = "hidden";
			track.track.oncuechange = () => {
				const active = Array.from(track.track.activeCues ?? []) as VTTCue[];
				subtitle.empty();
				for (const cue of active) {
					for (const line of cue.text.split("\n")) {
						const value = line.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
						subtitle.createDiv({ text: value });
					}
				}
			};
		}
	}

	onClose() {
		this.element?.pause();
		this.contentEl.empty();
		this.element = null;
		if (this.sourceUrl) URL.revokeObjectURL(this.sourceUrl);
	}
}
