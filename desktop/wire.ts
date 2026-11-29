import type { Cue } from "../meeting";

export type Phase = "ready" | "recording" | "stopping" | "importing" | "transcribing" | "translating" | "reporting" | "complete" | "error";
export type Provider = "auto" | "openai" | "device";
export type CaptureSource = "mixed" | "system" | "mic";
export interface RecordingInputs {
	source: CaptureSource;
	outputDevice: string;
	floating: boolean;
}
export interface Options {
	provider: Provider;
	languageA: string;
	languageB: string;
	reportLanguage: string;
}
export interface Entry {
	id: string;
	title: string;
	started: string;
	file: string;
	status: "recording" | "processing" | "complete" | "error";
	options: Options;
}
export interface CaptionView {
	source: string;
	translation: string;
	tentative: boolean;
	start?: number;
}
export interface State {
	phase: Phase;
	entry?: Entry;
	cues: Cue[];
	partial: string;
	liveCaption?: CaptionView;
	report: string;
	progress: string;
	warning: string;
	hasOpenAI: boolean;
	mediaUrl?: string;
	vtt?: string;
}
export interface DesktopAPI {
	state(): Promise<State>;
	history(): Promise<Entry[]>;
	open(id: string): Promise<void>;
	importMedia(options: Options): Promise<void>;
	reprocess(options: Options): Promise<void>;
	start(mime: string, offset: number, options: Options, inputs: RecordingInputs): Promise<{ rate: number; id: string }>;
	prepare(provider: Provider): Promise<number>;
	playbackDevices(): Promise<string[]>;
	setFloating(visible: boolean): Promise<void>;
	sendPlaybackCaption(source: string, translation: string): void;
	pcm(id: string, data: ArrayBuffer): void;
	append(id: string, data: ArrayBuffer): Promise<void>;
	stop(id: string): Promise<void>;
	showFiles(): Promise<void>;
	onState(listener: (state: State) => void): void;
	onCloseRecording(listener: () => void): void;
	onSystemPCM(listener: (data: Uint8Array) => void): void;
	onFloating(listener: (visible: boolean) => void): void;
}

declare global {
	interface Window { echo: DesktopAPI }
}
