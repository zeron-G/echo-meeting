import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, session, shell } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { access } from "fs/promises";
import { join, resolve } from "path";
import { pathToFileURL } from "url";
import { isMedia, MEDIA_FORMATS } from "../meeting";
import { MeetingRuntime } from "./runtime";
import { FloatingCaptions } from "./floating";
import { WindowsLoopback } from "./loopback";
import type { Options, Provider, RecordingInputs, State } from "./wire";

protocol.registerSchemesAsPrivileged([
	{ scheme: "echo-media", privileges: { secure: true, standard: true, stream: true, supportFetchAPI: true } },
]);

app.setName("Echo Meeting");
const ownsInstance = app.requestSingleInstanceLock();
if (!ownsInstance) app.quit();

let window: BrowserWindow | undefined;
let runtime: MeetingRuntime;
let systemAudio: WindowsLoopback | undefined;
let loopback: ReturnType<WindowsLoopback["start"]> | undefined;
let activeRecordingId: string | undefined;
let starting = false;
let closing = false;
let recordingOverlay = false;
const page = pathToFileURL(join(__dirname, "index.html")).href;
const floatingPage = pathToFileURL(join(__dirname, "floating.html")).href;
const floating = new FloatingCaptions(visible => {
	if (window && !window.isDestroyed()) window.webContents.send("echo:floating-visible", visible);
});

function stopLoopback() {
	loopback?.close();
	loopback = undefined;
}

function authorize(event: IpcMainInvokeEvent) {
	if (!window || event.sender !== window.webContents || event.senderFrame?.url !== page) {
		throw new Error("无法识别请求来源。");
	}
}

function choice(value: unknown): Provider {
	if (value === "auto" || value === "openai" || value === "device") return value;
	throw new Error("语音识别提供方无效。");
}

function settings(value: Options): Options {
	const languages = [value?.languageA, value?.languageB, value?.reportLanguage];
	if (languages.some(language => typeof language !== "string" || !/^[\p{L}\p{N} ()-]{1,50}$/u.test(language))) {
		throw new Error("请选择字幕和报告语言。");
	}
	return { languageA: languages[0], languageB: languages[1], reportLanguage: languages[2], provider: choice(value.provider) };
}

function publish(state: State) {
	if (window && !window.isDestroyed()) window.webContents.send("echo:state", state);
	if (state.phase === "recording") {
		floating.update(state);
	} else if (recordingOverlay) {
		recordingOverlay = false;
		floating.hide();
	}
}

function finishClosing() {
	if (closing && !starting && !runtime.busy && window && !window.isDestroyed()) window.close();
}

async function command<T>(event: IpcMainInvokeEvent, operation: () => Promise<T>) {
	authorize(event);
	try {
		return await operation();
	} finally {
		finishClosing();
	}
}

function registerHandlers() {
	ipcMain.handle("echo:state", event => command(event, () => runtime.snapshot()));
	ipcMain.handle("echo:history", event => command(event, () => runtime.history()));
	ipcMain.handle("echo:open", (event, id: string) => command(event, () => runtime.open(id)));
	ipcMain.handle("echo:reprocess", (event, options: Options) => command(event, () => runtime.reprocess(settings(options))));
	ipcMain.handle("echo:prepare", (event, provider: Provider) => command(event, () => runtime.sampleRate(choice(provider))));
	ipcMain.handle("echo:playback-devices", event => command(event, () => systemAudio?.devices() ?? Promise.resolve([])));
	ipcMain.handle("echo:set-floating", (event, visible: boolean) => command(event, async () => {
		const state = await runtime.snapshot();
		if (visible && (state.phase === "recording" || state.mediaUrl)) {
			recordingOverlay = state.phase === "recording";
			floating.show(window);
		} else {
			floating.hide();
		}
	}));
	ipcMain.on("echo:hide-floating", event => {
		if (event.sender === floating.contents && event.senderFrame?.url === floatingPage) floating.hide();
	});
	ipcMain.on("echo:playback-caption", (event, source: string, translation: string) => {
		if (event.sender !== window?.webContents || event.senderFrame?.url !== page || runtime.isRecording) return;
		if (typeof source === "string" && typeof translation === "string") floating.preview(source.slice(0, 800), translation.slice(0, 800));
	});
	ipcMain.handle("echo:start", (event, mime: string, offset: number, options: Options, inputs: RecordingInputs) => command(event, async () => {
		if (typeof mime !== "string" || !/^audio\/(?:webm|ogg|mp4)(?:;[^ ]*)?$/.test(mime)) throw new Error("录音格式无效。");
		if (!Number.isFinite(offset) || offset < 0 || offset > 2) throw new Error("录音时间无效。");
		if (starting || runtime.busy) throw new Error("当前已有会议正在处理。");
		if (!["mixed", "system", "mic"].includes(inputs?.source) || typeof inputs.outputDevice !== "string" || inputs.outputDevice.length > 300) {
			throw new Error("无效的录音来源。");
		}
		const config = settings(options);
		starting = true;
		try {
			let playbackDevice: string | undefined;
			if (inputs.source !== "mic") {
				if (!systemAudio) throw new Error("电脑声音采集需要 Windows。");
				const rate = await runtime.sampleRate(config.provider);
				loopback = systemAudio.start(rate, inputs.outputDevice, data => {
					if (window && !window.isDestroyed()) window.webContents.send("echo:system-audio", data);
				}, details => runtime.systemAudioFailed(details));
				playbackDevice = await loopback.ready;
			}
			if (closing) throw new Error("窗口正在关闭，录音尚未开始。");
			const recording = await runtime.start(mime, offset, config, playbackDevice);
			activeRecordingId = recording.id;
			recordingOverlay = inputs.floating === true;
			if (recordingOverlay) floating.show(window);
			else floating.hide();
			return recording;
		} catch (error) {
			stopLoopback();
			throw error;
		} finally {
			starting = false;
		}
	}));
	ipcMain.handle("echo:append", (event, id: string, data: ArrayBuffer) => command(event, () => runtime.append(id, data)));
	ipcMain.handle("echo:stop", (event, id: string) => command(event, async () => {
		if (id === activeRecordingId) {
			stopLoopback();
			activeRecordingId = undefined;
		}
		await runtime.stop(id);
	}));
	ipcMain.on("echo:pcm", (event, id: string, data: ArrayBuffer) => {
		if (window && event.sender === window.webContents && event.senderFrame?.url === page) runtime.pcm(id, data);
	});
	ipcMain.handle("echo:showFiles", event => command(event, async () => {
		const state = await runtime.snapshot();
		if (state.entry) {
			const error = await shell.openPath(runtime.directory(state.entry.id));
			if (error) throw new Error(error);
		}
	}));
	ipcMain.handle("echo:import", (event, options: Options) => command(event, async () => {
		if (!window || starting || runtime.busy) return;
		const result = await dialog.showOpenDialog(window, {
			title: "选择会议视频或录音",
			properties: ["openFile"],
			filters: [{ name: "音频和视频", extensions: MEDIA_FORMATS.split(",") }],
		});
		if (!result.canceled && result.filePaths[0]) await runtime.importFile(result.filePaths[0], settings(options));
	}));
}

function createWindow() {
	window = new BrowserWindow({
		width: 1200,
		height: 820,
		minWidth: 790,
		minHeight: 630,
		backgroundColor: "#f4f5f0",
		webPreferences: {
			preload: join(__dirname, "preload.js"),
			contextIsolation: true,
			sandbox: true,
			nodeIntegration: false,
			backgroundThrottling: false,
		},
	});
	window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
	window.webContents.on("will-navigate", event => event.preventDefault());
	window.on("close", event => {
		if (starting || runtime.busy) {
			event.preventDefault();
			closing = true;
			window?.webContents.send("echo:closeRecording");
		}
	});
	window.on("closed", () => { window = undefined; closing = false; floating.destroy(); });
	void window.loadFile(join(__dirname, "index.html"));
}

if (ownsInstance) {
	app.on("second-instance", () => {
		if (window?.isMinimized()) window.restore();
		window?.focus();
	});
	app.whenReady().then(async () => {
		const repo = resolve(__dirname, "../..");
		const bundledScripts = join(process.resourcesPath, "py");
		const packaged = await access(join(bundledScripts, "echo_pipeline.py")).then(() => true, () => false);
		const scripts = process.env.ECHO_MEETING_PY_DIR || (packaged ? bundledScripts : join(repo, "py"));
		const executable = process.platform === "win32" ? "Scripts/python.exe" : "bin/python";
		const python = process.env.ECHO_MEETING_PYTHON || (packaged
			? join(process.resourcesPath, "python", "python.exe")
			: join(scripts, ".venv", executable));
		await access(python).catch(() => { throw new Error("找不到 Python 环境。请先按 README 安装 py/requirements.txt。"); });
		runtime = new MeetingRuntime(
			process.env.ECHO_MEETING_OUTPUT || join(app.getPath("home"), "Echo Meetings"),
			python, scripts, publish,
		);
		if (process.platform === "win32") systemAudio = new WindowsLoopback(python, scripts);
		Menu.setApplicationMenu(null);
		registerHandlers();

		session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
			callback(contents === window?.webContents && permission === "media");
		});
		session.defaultSession.setPermissionCheckHandler((contents, permission) =>
			contents === window?.webContents && permission === "media");
		protocol.handle("echo-media", async request => {
			const url = new URL(request.url);
			const [, id, file, ...extra] = url.pathname.split("/");
			if (url.hostname !== "recording" || extra.length || !file || !isMedia(file)) return new Response(null, { status: 404 });
			try {
				const entry = await runtime.entry(id);
				if (entry.file !== file) return new Response(null, { status: 404 });
				return await net.fetch(pathToFileURL(join(runtime.directory(id), entry.file)).href, {
					headers: request.headers, method: request.method,
				});
			} catch {
				return new Response(null, { status: 404 });
			}
		});

		createWindow();
		app.on("activate", () => { if (!window) createWindow(); });
	}).catch(error => {
		dialog.showErrorBox("Echo Meeting 无法启动", error instanceof Error ? error.message : String(error));
		app.quit();
	});
	app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
	app.on("before-quit", stopLoopback);
}
