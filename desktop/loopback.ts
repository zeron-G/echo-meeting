import { spawn } from "child_process";
import { createInterface } from "readline";
import { join } from "path";
import { runPython } from "../speech";

interface LoopbackEvent {
	ready?: string;
	pcm?: string;
}

export class WindowsLoopback {
	constructor(private python: string, private scripts: string) {}

	async devices() {
		const result = await runPython(
			{ executable: this.python, script: join(this.scripts, "echo_loopback.py"), env: process.env },
			["--list"], AbortSignal.timeout(5000),
		);
		return (JSON.parse(result) as { devices: string[] }).devices;
	}

	start(rate: number, device: string, onPCM: (data: Uint8Array) => void, onError: (details: string) => void) {
		const worker = spawn(this.python, [join(this.scripts, "echo_loopback.py"),
			"--rate", String(rate), "--device", device], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, PYTHONIOENCODING: "utf-8" },
			windowsHide: true,
		});
		let details = "";
		let started = false;
		let stopping = false;
		const ready = new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => {
				reject(new Error("打开 Windows 播放设备超时。"));
				worker.kill();
			}, 6000);
			const fail = (text: string) => {
				clearTimeout(timer);
				if (!started) reject(new Error(text));
				else if (!stopping) onError(text);
			};
			worker.stderr.setEncoding("utf8").on("data", (data: string) => { details = (details + data).slice(-400); });
			worker.once("error", error => fail(error.message));
			worker.once("close", () => fail(details.trim() || "Windows 播放设备的音频流已结束。"));
			createInterface({ input: worker.stdout }).on("line", line => {
				if (stopping) return;
				try {
					const result = JSON.parse(line) as LoopbackEvent;
					if (result.ready) {
						started = true;
						clearTimeout(timer);
						resolve(result.ready);
					} else if (result.pcm) {
						const data = Buffer.from(result.pcm, "base64");
						onPCM(Uint8Array.from(data));
					}
				} catch {
					fail("Windows 播放设备返回了无效的音频。");
					worker.kill();
				}
			});
		});
		return { ready, close: () => { stopping = true; worker.kill(); } };
	}
}
