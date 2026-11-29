import { CAPTURE_WORKLET } from "../capture";
import type { Cue } from "../meeting";
import { SYSTEM_INPUT_WORKLET } from "./system-input";
import type { CaptureSource, Entry, Options, Phase, Provider, State } from "./wire";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const record = el<HTMLButtonElement>("record");
const importButton = el<HTMLButtonElement>("import");
const mic = el<HTMLSelectElement>("mic");
const source = el<HTMLSelectElement>("capture-source");
const output = el<HTMLSelectElement>("output");
const provider = el<HTMLSelectElement>("provider");
const langA = el<HTMLSelectElement>("lang-a");
const langB = el<HTMLSelectElement>("lang-b");
const reportLang = el<HTMLSelectElement>("report-lang");
const player = el<HTMLVideoElement>("player");
const captions = el("captions");
const report = el("report");
const warning = el("warning");
const fileButton = el<HTMLButtonElement>("files");
const retry = el<HTMLButtonElement>("retry");
const floatingButton = el<HTMLButtonElement>("floating");
const windows = /Windows/i.test(navigator.userAgent);
for (const choice of ["mixed", "system"]) {
	if (!windows) source.querySelector(`option[value="${choice}"]`)?.remove();
}
el("output-label").hidden = !windows;

const phases: Record<Phase, string> = {
	ready: "就绪", recording: "会议进行中", stopping: "正在结束", importing: "正在导入",
	transcribing: "正在转写", translating: "正在翻译", reporting: "正在生成报告", complete: "已完成", error: "处理暂停",
};
const languageChoices = [
	["Simplified Chinese", "简体中文"], ["Traditional Chinese", "繁體中文"], ["English", "English"],
	["Japanese", "日本語"], ["Korean", "한국어"], ["Spanish", "Español"], ["French", "Français"], ["German", "Deutsch"],
];
for (const select of [langA, langB, reportLang]) {
	for (const [id, label] of languageChoices) select.add(new Option(label, id));
}
langB.value = "English";

let state: State = { phase: "ready", cues: [], partial: "", report: "", progress: "", warning: "", hasOpenAI: false };
let history: Entry[] = [];
let localBusy = false;
let tab: "subtitles" | "report" = "subtitles";
let pendingClose = false;
let localWarning = "";
let previousCaptions = "";
let previousReport = "";
let trackUrl = "";
let mediaKey = "";
let floatingVisible = false;
let playbackText = ["", ""];

interface Capture {
	id: string;
	recorder: MediaRecorder;
	context: AudioContext;
	streams: MediaStream[];
	writes: Promise<void>;
	finalizing: boolean;
	systemInput?: AudioWorkletNode;
	meters: Array<{ input: AnalyserNode; display: HTMLMeterElement; buffer: Float32Array<ArrayBuffer> }>;
}
let capture: Capture | undefined;
const pending = () => !["ready", "complete", "error", "recording"].includes(state.phase);
const options = (): Options => ({
	provider: provider.value as Provider, languageA: langA.value, languageB: langB.value, reportLanguage: reportLang.value,
});

function savePreferences() {
	localStorage.setItem("echo.preferences", JSON.stringify({ ...options(), source: source.value, outputDevice: output.value }));
	render();
}
let previousOutput = "";
try {
	const saved = JSON.parse(localStorage.getItem("echo.preferences") ?? "{}");
	provider.value = ["auto", "openai", "device"].includes(saved.provider) ? saved.provider : "auto";
	for (const [select, key] of [[langA, "languageA"], [langB, "languageB"], [reportLang, "reportLanguage"]] as const) {
		if (languageChoices.some(([id]) => id === saved[key])) select.value = saved[key];
	}
	source.value = windows && ["mixed", "system", "mic"].includes(saved.source) ? saved.source : windows ? "mixed" : "mic";
	previousOutput = typeof saved.outputDevice === "string" ? saved.outputDevice : "";
} catch { /* use defaults */ }
for (const field of [provider, langA, langB, reportLang, source, output]) field.addEventListener("change", savePreferences);

function renderWarning() {
	const closing = pendingClose && (pending() || capture) ? "报告生成完成后会关闭窗口。" : "";
	const text = [localWarning, state.warning, closing].filter(Boolean).join(" ");
	warning.hidden = !text;
	warning.textContent = text;
}

function render() {
	const recording = state.phase === "recording";
	const locked = localBusy || recording || pending();
	el("status").dataset.phase = state.phase;
	el("status-label").textContent = phases[state.phase];
	el("meeting-title").textContent = state.entry?.title ?? "会议工作台";
	const speech = options().provider === "openai" || (options().provider === "auto" && state.hasOpenAI)
		? "OpenAI 转写" : "本机 Whisper";
	el("meta").textContent = state.progress || (state.entry
		? new Date(state.entry.started).toLocaleString("zh-CN", { hour12: false })
		: speech + " · 开始会议或导入视频");
	el("record-label").textContent = recording ? "结束并生成报告" : "开始会议";
	record.classList.toggle("recording", recording);
	record.disabled = localBusy || pending() || (recording && !capture);
	importButton.disabled = locked;
	for (const field of [mic, output, source, provider, langA, langB, reportLang]) field.disabled = locked;
	mic.disabled ||= source.value === "system";
	output.disabled ||= source.value === "mic";
	floatingButton.hidden = !recording && !state.mediaUrl;
	floatingButton.textContent = floatingVisible ? "隐藏悬浮字幕" : "悬浮字幕";
	floatingButton.setAttribute("aria-pressed", String(floatingVisible));
	el("input-levels").hidden = !(recording && capture);
	el("system-level-label").hidden = source.value === "mic";
	el("mic-level-label").hidden = source.value === "system";
	fileButton.hidden = !state.entry || locked;
	retry.hidden = !state.entry || locked;
	el("cue-count").textContent = state.cues.length ? state.cues.length + " 条字幕" : "";
	for (const item of Array.from(el("history").querySelectorAll<HTMLButtonElement>("button"))) {
		item.disabled = locked;
		item.classList.toggle("selected", item.dataset.id === state.entry?.id);
	}
	renderWarning();
	renderCaptions();
	renderReport();
	renderPlayback();
}

function showTab(next: typeof tab) {
	tab = next;
	el("subtitles").hidden = tab !== "subtitles";
	report.hidden = tab !== "report";
	for (const [id, value] of [["tab-subtitles", "subtitles"], ["tab-report", "report"]]) {
		el(id).classList.toggle("active", value === tab);
		el(id).setAttribute("aria-pressed", String(value === tab));
	}
}

function time(value: number) {
	const seconds = Math.max(0, Math.floor(value));
	const hours = Math.floor(seconds / 3600);
	const text = [Math.floor(seconds / 60) % 60, seconds % 60].map(part => String(part).padStart(2, "0")).join(":");
	return hours ? hours + ":" + text : text;
}

function textNode(tag: string, text: string, className = "") {
	const node = document.createElement(tag);
	node.textContent = text;
	node.className = className;
	return node;
}

function renderCaptions() {
	const live = state.phase === "recording" || state.phase === "stopping";
	const current = live ? state.liveCaption : undefined;
	const visible = state.cues.slice(live ? -90 : 0);
	const key = JSON.stringify([state.entry?.id, visible, current, live]);
	if (key === previousCaptions) return;
	previousCaptions = key;
	const bottom = captions.scrollHeight - captions.clientHeight - captions.scrollTop < 65;
	const offset = captions.scrollTop;
	if (!visible.length && !current?.source) {
		const empty = document.createElement("div");
		empty.className = "empty";
		const waves = document.createElement("div");
		waves.className = "waves";
		waves.setAttribute("aria-hidden", "true");
		for (let i = 0; i < 5; i++) waves.append(document.createElement("i"));
		empty.append(waves, textNode("strong", live ? "正在聆听" : "等候语音输入"),
			textNode("p", live ? "说话后，原文和译文会出现在这里。" : "会议字幕会按时间在这里显示。"));
		captions.replaceChildren(empty);
		return;
	}
	const list = document.createDocumentFragment();
	const add = (cue: Cue, partial = false) => {
		const row = document.createElement("div");
		row.className = "cue";
		const timestamp = textNode("time", partial ? "···" : time(cue.start));
		if (state.mediaUrl && !partial) {
			const seek = textNode("button", timestamp.textContent ?? "", "seek");
			seek.title = "跳到此处";
			seek.onclick = () => { player.currentTime = cue.start; void player.play().catch(() => undefined); };
			timestamp.replaceChildren(seek);
		}
		row.append(timestamp, textNode("div", cue.text, "original"));
		row.append(textNode("div", cue.translation || (live ? "翻译中…" : "译文待生成"), "translated" + (cue.translation ? "" : " pending")));
		list.append(row);
	};
	visible.forEach(cue => add(
		current && !current.tentative && current.start === cue.start && current.source === cue.text
			? { ...cue, translation: current.translation || cue.translation } : cue,
	));
	if (current?.tentative) add({ start: 0, end: 0, text: current.source, translation: current.translation }, true);
	captions.replaceChildren(list);
	captions.scrollTop = live && bottom ? captions.scrollHeight : offset;
}

function renderReport() {
	const text = state.report;
	const key = state.entry?.id + "\n" + text;
	if (previousReport === key) return;
	previousReport = key;
	report.replaceChildren();
	if (!text) {
		report.append(textNode("p", "会议结束或视频处理完成后，报告会出现在这里。"));
		return;
	}
	let list: HTMLUListElement | undefined;
	for (const line of text.split(/\r?\n/)) {
		const head = /^#{1,6}\s+(.+)$/.exec(line);
		const bullet = /^\s*[-*]\s+(.+)$/.exec(line);
		if (head) {
			list = undefined;
			report.append(textNode("h3", head[1]));
		} else if (bullet) {
			if (!list) {
				list = document.createElement("ul");
				report.append(list);
			}
			list.append(textNode("li", bullet[1].replace(/\*\*/g, "")));
		} else {
			list = undefined;
			if (line.trim()) report.append(textNode("p", line.replace(/\*\*/g, "")));
		}
	}
}

function renderPlayback() {
	const key = (state.mediaUrl ?? "") + "\n" + (state.vtt ?? "");
	if (key === mediaKey) return;
	mediaKey = key;
	const playback = el("playback");
	const overlay = el("overlay");
	playback.hidden = !state.mediaUrl;
	overlay.textContent = "";
	playbackText = ["", ""];
	window.echo.sendPlaybackCaption("", "");
	player.replaceChildren();
	if (trackUrl) URL.revokeObjectURL(trackUrl);
	trackUrl = "";
	if (!state.mediaUrl) {
		player.removeAttribute("src");
		player.load();
		return;
	}
	if (player.getAttribute("src") !== state.mediaUrl) player.src = state.mediaUrl;
	player.onerror = () => { overlay.textContent = "当前格式无法预览。原始媒体和字幕可在成果文件中打开。"; };
	if (state.vtt) {
		trackUrl = URL.createObjectURL(new Blob([state.vtt], { type: "text/vtt" }));
		const track = document.createElement("track");
		track.src = trackUrl;
		track.kind = "subtitles";
		player.append(track);
		track.track.mode = "hidden";
		track.track.oncuechange = () => {
			const active = Array.from(track.track.activeCues ?? []) as VTTCue[];
			overlay.textContent = active.map(cue => cue.text).join("\n")
				.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
			playbackText = overlay.textContent.split("\n", 2);
			window.echo.sendPlaybackCaption(playbackText[0] ?? "", playbackText[1] ?? "");
		};
	}
}

async function showHistory() {
	history = await window.echo.history();
	const list = el("history");
	list.replaceChildren();
	for (const meeting of history) {
		const button = document.createElement("button");
		button.dataset.id = meeting.id;
		button.append(textNode("span", meeting.title),
			textNode("small", new Date(meeting.started).toLocaleString("zh-CN", { hour12: false })));
		button.onclick = () => void task(async () => {
			await window.echo.open(meeting.id);
			showTab("subtitles");
		});
		list.append(button);
	}
	if (!history.length) list.append(textNode("span", "暂无会议", "history-empty"));
	render();
}

async function updateDevices() {
	const selected = mic.value;
	const devices = await navigator.mediaDevices.enumerateDevices();
	mic.replaceChildren(new Option("系统默认", ""));
	for (const device of devices.filter(device => device.kind === "audioinput" && device.deviceId && device.deviceId !== "default")) {
		mic.add(new Option(device.label || "音频输入", device.deviceId));
	}
	if (Array.from(mic.options).some(item => item.value === selected)) mic.value = selected;
}

async function updatePlaybackDevices() {
	if (!windows) return;
	const selected = output.value || previousOutput;
	previousOutput = "";
	const devices = await window.echo.playbackDevices();
	output.replaceChildren(new Option("Windows 默认播放设备", ""));
	for (const device of devices) {
		output.add(new Option(device.replace(/\s*\[Loopback\]$/i, ""), device));
	}
	if (devices.includes(selected)) output.value = selected;
}

async function task(operation: () => Promise<void>) {
	if (localBusy) return;
	localBusy = true;
	localWarning = "";
	render();
	try {
		await operation();
	} catch (error) {
		localWarning = error instanceof Error ? error.message : String(error);
	} finally {
		localBusy = false;
		render();
	}
}

async function begin() {
	const config = options();
	const inputSource = source.value as CaptureSource;
	if (config.languageA === config.languageB) throw new Error("请选择两种不同的字幕语言。");
	const streams: MediaStream[] = [];
	let context: AudioContext | undefined;
	let id: string | undefined;
	try {
		if (inputSource !== "system") {
			const microphone = await navigator.mediaDevices.getUserMedia({
				audio: mic.value ? { deviceId: { exact: mic.value } } : true,
			});
			streams.push(microphone);
		}
		const rate = await window.echo.prepare(config.provider);
		context = new AudioContext({ sampleRate: rate });
		const mix = context.createGain();
		mix.gain.value = inputSource === "mixed" ? .5 : 1;
		const audio = context.createMediaStreamDestination();
		mix.connect(audio);
		const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET, SYSTEM_INPUT_WORKLET], { type: "application/javascript" }));
		try {
			await context.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}
		await context.resume();
		const audioContext = context;
		const meters: Capture["meters"] = [];
		const connectSource = (input: AudioNode, element: string) => {
			const analyser = audioContext.createAnalyser();
			analyser.fftSize = 1024;
			input.connect(analyser).connect(mix);
			meters.push({ input: analyser, display: el<HTMLMeterElement>(element), buffer: new Float32Array(analyser.fftSize) });
		};
		for (const stream of streams) connectSource(context.createMediaStreamSource(stream), "mic-level");
		const systemInput = inputSource !== "mic" ? new AudioWorkletNode(context, "echo-system-input", {
			numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
		}) : undefined;
		if (systemInput) connectSource(systemInput, "system-level");
		const worklet = new AudioWorkletNode(context, "echo-frames", { channelCount: 1, channelCountMode: "explicit" });
		const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg", "audio/mp4"];
		const mime = preferred.find(value => MediaRecorder.isTypeSupported(value)) ?? "audio/webm";
		const recorder = new MediaRecorder(audio.stream, { mimeType: mime });
		const session = await window.echo.start(mime, 0, config, {
			source: inputSource, outputDevice: output.value, floating: true,
		});
		id = session.id;
		if (session.rate !== rate) throw new Error("音频配置已变更，请重新开始会议。");
		const active: Capture = { id, recorder, context, streams, writes: Promise.resolve(), finalizing: false, systemInput, meters };
		capture = active;
		recorder.addEventListener("dataavailable", event => {
			if (!event.data.size) return;
			active.writes = active.writes.then(async () => {
				await window.echo.append(active.id, await event.data.arrayBuffer());
			}).catch(error => {
				localWarning = "保存录音时发生错误。 " + String(error);
				renderWarning();
				end();
			});
		});
		recorder.addEventListener("stop", () => void finish(active), { once: true });
		recorder.addEventListener("error", () => {
			localWarning = "录音设备发生错误，正在保存已有的音频。";
			renderWarning();
		}, { once: true });
		worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => window.echo.pcm(active.id, event.data);
		mix.connect(worklet).connect(context.destination);
		recorder.start(1000);
		requestAnimationFrame(() => updateMeters(active));
		showTab("subtitles");
		void updateDevices().catch(() => undefined);
	} catch (error) {
		capture = undefined;
		streams.flatMap(stream => stream.getTracks()).forEach(track => track.stop());
		if (context) await context.close().catch(() => undefined);
		if (id) await window.echo.stop(id);
		throw error;
	}
}

function updateMeters(active: Capture) {
	if (capture !== active || active.finalizing) return;
	for (const { input, display, buffer } of active.meters) {
		input.getFloatTimeDomainData(buffer);
		let energy = 0;
		for (const value of buffer) energy += value * value;
		display.value = Math.min(1, Math.sqrt(energy / buffer.length) * 6);
	}
	requestAnimationFrame(() => updateMeters(active));
}

function end() {
	if (capture?.recorder.state === "recording") capture.recorder.stop();
	else if (capture) void finish(capture);
}

async function finish(active: Capture) {
	if (active.finalizing) return;
	active.finalizing = true;
	localBusy = true;
	render();
	try {
		active.streams.flatMap(stream => stream.getTracks()).forEach(track => track.stop());
		await active.context.close().catch(() => undefined);
		await active.writes;
		await window.echo.stop(active.id);
	} catch (error) {
		localWarning = String(error);
	} finally {
		capture = undefined;
		localBusy = false;
		render();
		void showHistory().catch(() => undefined);
	}
}

record.onclick = () => {
	if (capture) end();
	else void task(begin);
};
importButton.onclick = () => void task(async () => {
	const config = options();
	if (config.languageA === config.languageB) throw new Error("请选择两种不同的字幕语言。");
	await window.echo.importMedia(config);
	await showHistory();
});
retry.onclick = () => void task(async () => {
	const config = options();
	if (config.languageA === config.languageB) throw new Error("请选择两种不同的字幕语言。");
	await window.echo.reprocess(config);
	await showHistory();
});
fileButton.onclick = () => void task(() => window.echo.showFiles());
floatingButton.onclick = () => {
	void window.echo.setFloating(!floatingVisible).then(() => {
		if (state.phase !== "recording") window.echo.sendPlaybackCaption(playbackText[0] ?? "", playbackText[1] ?? "");
	}).catch(error => { localWarning = String(error); renderWarning(); });
};
el("tab-subtitles").onclick = () => showTab("subtitles");
el("tab-report").onclick = () => showTab("report");

window.echo.onCloseRecording(() => { pendingClose = true; end(); renderWarning(); });
window.echo.onFloating(visible => { floatingVisible = visible; render(); });
window.echo.onSystemPCM(data => capture?.systemInput?.port.postMessage(data));
window.echo.onState(next => {
	const previous = state.phase;
	state = next;
	if (state.phase === "complete" && !["ready", "complete", "error"].includes(previous)) showTab("report");
	render();
});
void task(async () => {
	state = await window.echo.state();
	await showHistory();
	await updateDevices();
	await updatePlaybackDevices().catch(() => undefined);
});
