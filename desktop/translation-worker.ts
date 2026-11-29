import { spawn } from "child_process";
import { createInterface } from "readline";
import type { PythonCommand } from "../speech";
import type { Options } from "./wire";

interface ActiveRequest {
	delta: (text: string) => void;
	resolve: (text: string) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	text: string;
}

export class TranslationWorker {
	private child?: ReturnType<typeof launch>;
	private active?: ActiveRequest;
	private closed = false;

	constructor(private command: PythonCommand, private options: Options, private model: string) {
		this.open();
	}

	translate(source: string, onDelta: (text: string) => void) {
		if (this.closed) return Promise.reject(new Error("实时翻译已结束。"));
		if (this.active) return Promise.reject(new Error("实时翻译仍在处理另一段字幕。"));
		const child = this.child ?? this.open();
		return new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.finish(new Error("实时翻译等待超时。"));
				this.child = undefined;
				child.kill();
			}, 9500);
			this.active = { delta: onDelta, resolve, reject, timer, text: "" };
			child.stdin.write(JSON.stringify({
				source, languageA: this.options.languageA, languageB: this.options.languageB,
			}) + "\n");
		});
	}

	private open() {
		const child = launch(this.command, this.model);
		this.child = child;
		const fail = () => {
			if (this.child !== child) return;
			this.child = undefined;
			this.finish(new Error("无法启动 OAuth 实时翻译。"));
		};
		child.on("error", fail);
		child.on("close", fail);
		child.stdin.on("error", fail);
		child.stderr.resume();
		createInterface({ input: child.stdout }).on("line", line => {
			const current = this.active;
			if (this.child !== child || !current) return;
			try {
				const event = JSON.parse(line) as { delta?: string; done?: boolean; error?: string };
				if (event.delta) {
					current.text += event.delta;
					current.delta(current.text);
				} else if (event.done) {
					this.finish();
				} else if (event.error) {
					this.finish(new Error(event.error));
				}
			} catch {
				this.finish(new Error("实时翻译返回了无效的数据。"));
			}
		});
		return child;
	}

	private finish(error?: Error) {
		const current = this.active;
		if (!current) return;
		this.active = undefined;
		clearTimeout(current.timer);
		if (error) current.reject(error);
		else current.resolve(current.text.trim());
	}

	close() {
		this.closed = true;
		const child = this.child;
		this.child = undefined;
		this.finish(new Error("实时翻译已结束。"));
		child?.kill();
	}
}

function launch(command: PythonCommand, model: string) {
	const env: NodeJS.ProcessEnv = { ...command.env, PYTHONIOENCODING: "utf-8" };
	delete env.OPENAI_API_KEY;
	return spawn(command.executable, [command.script, "--model", model], { env, windowsHide: true });
}
