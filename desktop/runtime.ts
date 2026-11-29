import { randomUUID } from "crypto";
import { appendFile, copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from "fs/promises";
import { basename, extname, join } from "path";
import { isMedia, noteCaptions, transcript, translateCues, vtt } from "../meeting";
import type { Cue } from "../meeting";
import { localSpeech, LiveSpeech, openAISpeech, runPython } from "../speech";
import { readEchoEnv } from "../credentials";
import { LiveCaptions } from "./live-captions";
import { TranslationWorker } from "./translation-worker";
import type { Entry, Options, Provider, State } from "./wire";

const LIVE_MODEL = "gpt-live-transcribe";
const FILE_MODEL = "gpt-transcribe";
const TRANSLATION_MODEL = "codex/gpt-6-luna";
const REPORT_MODEL = "codex/gpt-6.2-sol";

interface Recording {
	entry: Entry;
	engine: LiveSpeech;
	writes: Promise<void>;
	captions: LiveCaptions;
	translator: TranslationWorker;
}

function message(error: unknown): string {
	return (error instanceof Error ? error.message : String(error))
		.replace(/sk-[A-Za-z0-9_-]{12,}/g, "[redacted]").slice(-600);
}

async function writeAtomic(path: string, text: string) {
	const temporary = path + ".new";
	await writeFile(temporary, text, "utf8");
	await rename(temporary, path);
}

export class MeetingRuntime {
	private state: State = { phase: "ready", cues: [], partial: "", report: "", progress: "", warning: "", hasOpenAI: false };
	private recording?: Recording;
	private operation = false;
	private lastPush = 0;

	constructor(
		readonly output: string, private python: string, private scripts: string,
		private emit: (state: State) => void,
	) {}

	get busy() { return this.operation || Boolean(this.recording); }
	get isRecording() { return Boolean(this.recording); }

	systemAudioFailed(details: string) {
		this.state.warning = "电脑声音输入已中断。 " + details;
		this.push();
	}

	async snapshot() {
		this.state.hasOpenAI = Boolean((await this.env()).OPENAI_API_KEY);
		return this.state;
	}

	private env() { return readEchoEnv(process.env.ECHO_MEETING_ENV); }

	private command(script: string, env: NodeJS.ProcessEnv) {
		return { executable: this.python, script: join(this.scripts, script), env };
	}

	private push(force = true) {
		if (!force && Date.now() - this.lastPush < 160) return;
		this.lastPush = Date.now();
		this.emit(this.state);
	}

	async sampleRate(provider: Provider) {
		return this.useOpenAI(provider, await this.env()) ? 24000 : 16000;
	}

	private useOpenAI(provider: Provider, env: NodeJS.ProcessEnv) {
		if (provider === "device") return false;
		if (env.OPENAI_API_KEY) return true;
		if (provider === "openai") throw new Error("OpenAI 语音识别需要配置 OPENAI_API_KEY。");
		return false;
	}

	private async newEntry(title: string, file: string, options: Options, status: Entry["status"]) {
		const started = new Date().toISOString();
		const id = started.slice(0, 19).replace(/[-:]/g, "") + "-" + randomUUID().slice(0, 8);
		const entry: Entry = { id, title, started, file, status, options };
		await mkdir(this.directory(id), { recursive: true });
		await this.saveEntry(entry);
		return entry;
	}

	directory(id: string) {
		if (typeof id !== "string" || !/^\d{8}T\d{6}-[a-f0-9]{8}$/.test(id)) throw new Error("无效的会议编号。");
		return join(this.output, id);
	}

	async entry(id: string): Promise<Entry> {
		const data = JSON.parse(await readFile(join(this.directory(id), "session.json"), "utf8")) as Entry;
		if (data.id !== id || !/^source\.[a-z0-9]+$/.test(data.file) || !isMedia(data.file)) throw new Error("会议记录无效。");
		return data;
	}

	async history(): Promise<Entry[]> {
		const entries = await readdir(this.output, { withFileTypes: true }).catch(error => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		const last = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse().slice(0, 35);
		const result = await Promise.all(last.map(id => this.entry(id).catch(() => null)));
		return result.filter((entry): entry is Entry => entry !== null);
	}

	private saveEntry(entry: Entry) {
		return writeAtomic(join(this.directory(entry.id), "session.json"), JSON.stringify(entry, null, 2));
	}

	private reset(entry: Entry, phase: State["phase"]) {
		this.state = { phase, entry, cues: [], partial: "", report: "", progress: "", warning: "", hasOpenAI: this.state.hasOpenAI };
		this.push();
	}

	async open(id: string) {
		if (this.busy) throw new Error("请等待当前会议处理完成。");
		this.operation = true;
		try {
			const entry = await this.entry(id);
			const folder = this.directory(id);
			const [cues, report, subtitles] = await Promise.all([
				readFile(join(folder, "captions.json"), "utf8").then(text => JSON.parse(text) as Cue[]).catch(() => []),
				readFile(join(folder, "report.md"), "utf8").catch(() => ""),
				readFile(join(folder, "captions.vtt"), "utf8").catch(() => ""),
			]);
			this.state = {
				phase: entry.status === "complete" ? "complete" : "error", entry, cues, report, vtt: subtitles,
				partial: "", progress: "", hasOpenAI: this.state.hasOpenAI, mediaUrl: this.mediaUrl(entry),
				warning: entry.status === "complete" ? "" : "这次会议未处理完。可以从保存的媒体重新处理。",
			};
			this.push();
		} finally {
			this.operation = false;
		}
	}

	async start(mime: string, offset: number, options: Options, playbackDevice?: string) {
		if (this.busy) throw new Error("当前已有会议正在处理。");
		this.operation = true;
		try {
			const env = await this.env();
			const cloud = this.useOpenAI(options.provider, env);
			const ext = mime.startsWith("audio/mp4") ? "m4a" : mime.startsWith("audio/ogg") ? "ogg" : "webm";
			const title = "会议 · " + new Date().toLocaleString("zh-CN", { hour12: false });
			const entry = await this.newEntry(title, "source." + ext, options, "recording");
			await writeFile(join(this.directory(entry.id), entry.file), "", { flag: "wx" });
			this.reset(entry, "recording");
			this.state.progress = (cloud ? LIVE_MODEL : "Whisper small")
				+ (playbackDevice ? " · " + playbackDevice.replace(/\s*\[Loopback\]$/i, "") : " · 麦克风");
			const rate = cloud ? 24000 : 16000;
			const translator = new TranslationWorker(
				this.command("echo_live_translate.py", env), options, TRANSLATION_MODEL.replace(/^codex\//, ""),
			);
			const captions = new LiveCaptions((source, delta) => translator.translate(source, delta), (view, force) => {
				this.state.liveCaption = view;
				this.state.partial = view?.tentative ? view.source : "";
				this.push(force === true);
			});
			let engine;
			try {
				engine = cloud ? openAISpeech(env.OPENAI_API_KEY, LIVE_MODEL, (part, id) => captions.partial(id, part))
					: localSpeech(this.command("echo_pipeline.py", env), "small");
			} catch (error) {
				translator.close();
				throw error;
			}
			this.recording = {
				entry, writes: Promise.resolve(), captions, translator,
				engine: new LiveSpeech(engine, rate, offset, cues => {
					for (const { liveId, ...cue } of cues) {
						this.state.cues.push(cue);
						captions.final(cue, liveId);
					}
				}, error => {
					this.state.warning = "实时字幕暂停。录音会继续保存。 " + message(error);
					captions.close();
					translator.close();
				}),
			};
			this.push();
			return { id: entry.id, rate };
		} finally {
			this.operation = false;
		}
	}

	pcm(id: string, data: ArrayBuffer) {
		if (this.recording?.entry.id === id && data instanceof ArrayBuffer && data.byteLength <= 4800 && data.byteLength % 2 === 0 && data.byteLength > 0) {
			this.recording.engine.push(data);
		}
	}

	append(id: string, data: ArrayBuffer) {
		const recording = this.recording;
		if (recording?.entry.id !== id) throw new Error("这次录音已经结束。");
		if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > 8 * 1024 * 1024) throw new Error("录音片段大小无效。");
		recording.writes = recording.writes.then(() => appendFile(
			join(this.directory(id), recording.entry.file), Buffer.from(data),
		));
		return recording.writes;
	}

	async stop(id: string) {
		const recording = this.recording;
		if (recording?.entry.id !== id || this.operation) return;
		this.operation = true;
		this.state.phase = "stopping";
		this.state.progress = "保存录音";
		this.push();
		try {
			await recording.writes;
			await recording.engine.finish();
			recording.captions.close();
			recording.translator.close();
			await this.runFile(recording.entry, this.state.cues);
		} catch (error) {
			await this.fail(recording.entry, error);
		} finally {
			recording.engine.close();
			recording.captions.close();
			recording.translator.close();
			this.recording = undefined;
			this.operation = false;
		}
	}

	async importFile(path: string, options: Options) {
		if (this.busy) throw new Error("请先结束当前会议。");
		if (!isMedia(path) || !(await stat(path)).isFile()) throw new Error("请选择受支持的音频或视频文件。");
		if (this.busy) throw new Error("请先结束当前会议。");
		this.operation = true;
		let entry: Entry | undefined;
		try {
			entry = await this.newEntry(basename(path), "source" + extname(path).toLowerCase(), options, "processing");
			this.reset(entry, "importing");
			await copyFile(path, join(this.directory(entry.id), entry.file));
			await this.runFile(entry);
		} catch (error) {
			if (!entry) throw error;
			await this.fail(entry, error);
		} finally {
			this.operation = false;
		}
	}

	async reprocess(options: Options) {
		const existing = this.state.entry;
		if (this.busy || !existing) return;
		this.operation = true;
		const entry = { ...existing, options };
		try {
			await this.runFile(entry, this.state.cues);
		} catch (error) {
			await this.fail(entry, error);
		} finally {
			this.operation = false;
		}
	}

	private async processing(entry: Entry, phase: State["phase"], progress = "") {
		Object.assign(this.state, { entry, phase, progress });
		this.push();
	}

	private async runFile(entry: Entry, fallback: Cue[] = []) {
		entry.status = "processing";
		this.state.report = "";
		this.state.vtt = undefined;
		this.state.mediaUrl = this.mediaUrl(entry);
		await this.saveEntry(entry);
		await this.processing(entry, "transcribing");
		const env = await this.env();
		const cloud = this.useOpenAI(entry.options.provider, env);
		const found: Cue[] = [];
		let fileFailed = false;
		const path = join(this.directory(entry.id), entry.file);
		try {
			await runPython(this.command("echo_pipeline.py", env), [
				path, "--provider", cloud ? "openai" : "device", "--model", cloud ? FILE_MODEL : "large-v3-turbo",
			], AbortSignal.timeout(6 * 60 * 60 * 1000), "", event => {
				if (event.cues) found.push(...event.cues);
				if (event.processed !== undefined) {
					this.state.progress = "已处理 " + Math.round(event.processed) + " 秒音频";
					this.push(false);
				}
			});
		} catch (error) {
			fileFailed = true;
			const surviving = fallback.length ? fallback : found;
			if (surviving.length) await this.saveCaptions(entry, surviving);
			if (!fallback.length) throw error;
			this.state.warning = "文件转写失败。报告使用实时字幕。 " + message(error);
		}
		const cues = found.length && !fileFailed ? found : fallback;
		cues.sort((a, b) => a.start - b.start);
		await this.saveCaptions(entry, cues);

		const pending = cues.filter(cue => !cue.translation);
		for (let i = 0; i < pending.length; i += 16) {
			await this.processing(entry, "translating", Math.min(i + 16, pending.length) + " / " + pending.length + " 条字幕");
			try {
				await this.translate(pending.slice(i, i + 16), env, entry.options, 55000);
			} catch (error) {
				this.state.warning = "译文未全部生成，原文已保存。 " + message(error);
				break;
			}
		}
		await this.saveCaptions(entry, cues);
		await this.processing(entry, "reporting");
		const report = cues.length
			? await this.runText(env, ["--model", REPORT_MODEL, "--language", entry.options.reportLanguage], transcript(cues), 20 * 60 * 1000)
			: "## 未识别到语音\n\n录音或视频已保存。";
		await writeAtomic(join(this.directory(entry.id), "report.md"),
			report + "\n");
		entry.status = "complete";
		await this.saveEntry(entry);
		this.state.report = report;
		await this.processing(entry, "complete");
	}

	private runText(env: NodeJS.ProcessEnv, args: string[], input: string, timeout: number) {
		// The translation and report paths only need the Codex local login.
		const textEnv = { ...env };
		delete textEnv.OPENAI_API_KEY;
		return runPython(this.command("echo_summarize.py", textEnv), args, AbortSignal.timeout(timeout), input);
	}

	private translate(cues: Cue[], env: NodeJS.ProcessEnv, options: Options, timeout: number) {
		return translateCues(cues, (args, input) => this.runText(env, args, input, timeout),
			TRANSLATION_MODEL, options.languageA, options.languageB);
	}

	private async saveCaptions(entry: Entry, cues: Cue[]) {
		const folder = this.directory(entry.id);
		const subtitles = vtt(cues);
		await writeAtomic(join(folder, "captions.json"), JSON.stringify(cues));
		await writeAtomic(join(folder, "captions.vtt"), subtitles);
		await writeAtomic(join(folder, "transcript.md"), noteCaptions(cues) + "\n");
		this.state.cues = cues;
		this.state.vtt = subtitles;
		this.push();
	}

	private mediaUrl(entry: Entry) {
		return "echo-media://recording/" + entry.id + "/" + entry.file;
	}

	private async fail(entry: Entry, error: unknown) {
		entry.status = "error";
		try {
			await this.saveEntry(entry);
			if (this.state.cues.length && !this.state.vtt) await this.saveCaptions(entry, this.state.cues);
		} finally {
			this.state.warning = message(error);
			this.state.mediaUrl = this.mediaUrl(entry);
			await this.processing(entry, "error", "可重新处理已保存的媒体");
		}
	}
}
