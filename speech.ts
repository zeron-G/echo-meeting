import { spawn } from "child_process";
import { createInterface } from "readline";
import { WebSocket as NodeWebSocket } from "ws";
import type { Cue } from "./meeting";

export interface PythonCommand {
	executable: string;
	script: string;
	env: NodeJS.ProcessEnv;
}

export interface SpeechResult {
	ready?: boolean;
	cues?: Cue[];
	processed?: number;
}

function python(command: PythonCommand, args: string[]) {
	return spawn(command.executable, [command.script, ...args], {
		env: { ...command.env, PYTHONIOENCODING: "utf-8" },
		windowsHide: true,
	});
}

export function runPython(
	command: PythonCommand, args: string[], signal: AbortSignal, input = "",
	onSpeech?: (event: SpeechResult) => void,
): Promise<string> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = python(command, args);
		const cancel = () => child.kill();
		signal.addEventListener("abort", cancel, { once: true });
		let output = "";
		let stderr = "";
		let parserError: unknown;
		child.stderr.setEncoding("utf8").on("data", (data: string) => { stderr = (stderr + data).slice(-1800); });
		child.stdin.on("error", () => { /* child close reports the underlying error */ });
		child.on("error", reject);
		if (onSpeech) {
			createInterface({ input: child.stdout }).on("line", line => {
				try {
					onSpeech(JSON.parse(line) as SpeechResult);
				} catch (error) {
					parserError = error;
					child.kill();
				}
			});
		} else {
			child.stdout.setEncoding("utf8").on("data", (data: string) => { output += data; });
		}
		child.on("close", code => {
			signal.removeEventListener("abort", cancel);
			if (signal.aborted) reject(signal.reason);
			else if (parserError) reject(parserError);
			else if (code !== 0) reject(new Error(stderr.trim() || "Python exited with code " + code));
			else resolve(output.trim());
		});
		child.stdin.end(input, "utf8");
	});
}

export interface SpeechCue extends Cue {
	liveId?: string;
}

interface SpeechEngine {
	append?(pcm: Buffer): void;
	discard?(): void;
	transcribe(pcm: Buffer, start: number, end: number): Promise<SpeechCue[]>;
	close(): void;
}

export function localSpeech(command: PythonCommand, model: string): SpeechEngine {
	const child = python(command, ["--live", "--provider", "device", "--model", model]);
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let failure = "";
	child.stderr.setEncoding("utf8").on("data", (data: string) => { failure = (failure + data).slice(-1800); });
	child.on("error", error => { failure = error.message; });
	child.stdin.on("error", () => { /* the stdout iterator reports worker shutdown */ });
	const read = async () => {
		const result = await lines.next();
		if (result.done) throw new Error(failure.trim() || "On-device speech worker stopped.");
		return JSON.parse(result.value) as SpeechResult;
	};
	const ready = read();
	void ready.catch(() => undefined);
	return {
		async transcribe(pcm, start) {
			if (!(await ready).ready) throw new Error("On-device speech worker did not initialize.");
			child.stdin.write(JSON.stringify({ audio: pcm.toString("base64"), start }) + "\n");
			return (await read()).cues ?? [];
		},
		close: () => { child.kill(); },
	};
}

export function openAISpeech(key: string, model: string, onPartial: (text: string, id: string) => void): SpeechEngine {
	const ws = new NodeWebSocket("wss://api.openai.com/v1/realtime?intent=transcription", {
		headers: { Authorization: "Bearer " + key },
		handshakeTimeout: 10000,
	});
	interface Turn {
		resolve: (result: { text: string; id: string }) => void;
		reject: (error: Error) => void;
		timer: ReturnType<typeof setTimeout>;
	}
	const awaitingCommit: Turn[] = [];
	const turns = new Map<string, Turn>();
	let terminalError: Error | undefined;
	let queuedBytes = 0;
	let configured = false;
	const drafts = new Map<string, string>();

	const clearTurn = (turn: Turn) => clearTimeout(turn.timer);
	const failConnection = (error: Error) => {
		if (terminalError) return;
		terminalError = error;
		for (const turn of [...awaitingCommit, ...turns.values()]) {
			clearTurn(turn);
			turn.reject(error);
		}
		awaitingCommit.length = 0;
		turns.clear();
		drafts.clear();
	};

	// Wait for the authenticated session update before sending audio. Preserve
	// append/commit ordering even if the first voice arrives during setup.
	let sending = Promise.resolve();
	const send = (event: object) => {
		sending = sending.then(async () => {
			await ready;
			if (terminalError) throw terminalError;
			ws.send(JSON.stringify(event));
		});
		void sending.catch(error => {
			failConnection(error);
			ws.terminate();
		});
	};

	const ready = new Promise<void>((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error("OpenAI Realtime setup timed out.")), 12000);
		const fail = (error: Error) => {
			clearTimeout(timeout);
			reject(error);
			failConnection(error);
		};
		ws.once("open", () => {
			ws.send(JSON.stringify({
				type: "session.update",
				session: {
					type: "transcription",
					audio: {
						input: {
							format: { type: "audio/pcm", rate: 24000 },
							transcription: model === "gpt-live-transcribe" ? { model, delay: "low" } : { model },
							turn_detection: null,
						},
					},
				},
			}));
		});
		ws.on("message", raw => {
			try {
				const event = JSON.parse(raw.toString());
				switch (event.type) {
					case "session.updated":
						clearTimeout(timeout);
						configured = true;
						resolve();
						break;
					case "input_audio_buffer.committed": {
						const turn = awaitingCommit.shift();
						if (turn) turns.set(event.item_id, turn);
						break;
					}
					case "conversation.item.input_audio_transcription.delta": {
						if (typeof event.item_id !== "string" || typeof event.delta !== "string") break;
						const text = (drafts.get(event.item_id) ?? "") + event.delta;
						drafts.set(event.item_id, text);
						onPartial(text, event.item_id);
						break;
					}
					case "conversation.item.input_audio_transcription.completed": {
						const turn = turns.get(event.item_id);
						drafts.delete(event.item_id);
						if (turn) {
							clearTurn(turn);
							turns.delete(event.item_id);
							turn.resolve({ text: event.transcript, id: event.item_id });
						}
						break;
					}
					case "input_audio_buffer.cleared":
						for (const id of drafts.keys()) {
							if (!turns.has(id)) {
								drafts.delete(id);
								onPartial("", id);
							}
						}
						break;
					case "conversation.item.input_audio_transcription.failed":
					case "error":
						fail(new Error(event.error?.message ?? "OpenAI Realtime transcription failed."));
						break;
				}
			} catch (error) {
				fail(error instanceof Error ? error : new Error(String(error)));
			}
		});
		ws.on("error", fail);
		ws.on("close", () => fail(new Error("OpenAI Realtime session closed.")));
	});
	void ready.catch(error => { failConnection(error); ws.terminate(); });
	return {
		append(pcm) {
			if (terminalError) return;
			queuedBytes += pcm.length;
			if (!configured && queuedBytes > 24000 * 2 * 14) {
				failConnection(new Error("OpenAI Realtime did not connect before the audio buffer filled."));
				ws.terminate();
				return;
			}
			send({ type: "input_audio_buffer.append", audio: pcm.toString("base64") });
		},
		discard() {
			queuedBytes = 0;
			send({ type: "input_audio_buffer.clear" });
		},
		async transcribe(_pcm, start, end) {
			if (terminalError) throw terminalError;
			queuedBytes = 0;
			const result = await new Promise<{ text: string; id: string }>((resolve, reject) => {
				const timer = setTimeout(() => {
					failConnection(new Error("OpenAI Realtime turn timed out."));
					ws.terminate();
				}, 25000);
				awaitingCommit.push({ resolve, reject, timer });
				send({ type: "input_audio_buffer.commit" });
			});
			const text = result.text.trim();
			return text ? [{ start, end, text, liveId: result.id }] : [];
		},
		close: () => { ws.terminate(); },
	};
}

export { CAPTURE_WORKLET } from "./capture";

export class LiveSpeech {
	private frames: Buffer[] = [];
	private previous: Buffer | undefined;
	private cursor: number;
	private start = 0;
	private voiced = 0;
	private silence = 0;
	private queued = 0;
	private pending = Promise.resolve();
	private failed = false;
	private closed = false;

	constructor(
		private engine: SpeechEngine, private rate: number, offset: number,
		private onCues: (cues: SpeechCue[]) => void, private onError: (err: unknown) => void,
	) {
		this.cursor = offset;
	}

	push(data: ArrayBuffer): void {
		if (this.closed || this.failed) return;
		const pcm = Buffer.from(data);
		const samples = new Int16Array(data);
		let energy = 0;
		for (const value of samples) energy += value * value;
		const speech = Math.sqrt(energy / samples.length) > 220;
		const seconds = samples.length / this.rate;
		if (speech && !this.frames.length) {
			this.start = this.cursor - (this.previous ? this.previous.length / (2 * this.rate) : 0);
			if (this.previous) {
				this.frames.push(this.previous);
				this.engine.append?.(this.previous);
			}
		}
		this.cursor += seconds;
		if (this.frames.length || speech) {
			this.frames.push(pcm);
			this.engine.append?.(pcm);
			this.voiced += speech ? seconds : 0;
			this.silence = speech ? 0 : this.silence + seconds;
			if (this.silence >= 0.5 || this.cursor - this.start >= 6) this.submit();
		} else {
			this.previous = pcm;
		}
	}

	private submit(): void {
		const frames = this.frames;
		const voiced = this.voiced;
		this.frames = [];
		this.previous = undefined;
		this.voiced = 0;
		this.silence = 0;
		if (this.failed || !frames.length) return;
		if (voiced < .15) {
			this.engine.discard?.();
			return;
		}
		if (this.queued >= 12) {
			this.abort(new Error("Live speech fell behind. The saved recording can be transcribed on stop."));
			return;
		}
		const { start, cursor } = this;
		this.queued++;
		// Realtime commits are transmitted immediately. Local requests use a
		// single model worker. Publish committed captions in audio order.
		const realtime = this.engine.append ? this.engine.transcribe(Buffer.alloc(0), start, cursor) : undefined;
		void realtime?.catch(() => undefined);
		this.pending = this.pending.then(async () => {
			if (!this.failed && !this.closed) {
				const cues = await (realtime ?? this.engine.transcribe(Buffer.concat(frames), start, cursor));
				if (!this.closed) this.onCues(cues);
			}
		}).catch(error => {
			if (!this.closed) this.abort(error);
		}).finally(() => { this.queued--; });
	}

	private abort(error: unknown): void {
		if (this.failed || this.closed) return;
		this.failed = true;
		this.engine.close();
		this.onError(error);
	}

	async finish(): Promise<void> {
		this.submit();
		const timer = setTimeout(() => {
			this.abort(new Error("Live speech did not finish in time. The audio was saved."));
		}, 20000);
		try {
			await this.pending;
		} finally {
			clearTimeout(timer);
			this.close();
		}
	}

	close(): void {
		this.closed = true;
		this.engine.close();
	}
}
