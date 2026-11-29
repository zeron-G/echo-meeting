import { BrowserWindow, screen } from "electron";
import { join } from "path";
import type { State } from "./wire";

export class FloatingCaptions {
	private window?: BrowserWindow;
	private payload = { source: "", translation: "", pending: false };
	private visible = false;

	constructor(private change: (visible: boolean) => void) {}

	get contents() { return this.window?.webContents; }

	show(parent?: BrowserWindow) {
		this.visible = true;
		if (this.window && !this.window.isDestroyed()) {
			if (!this.window.webContents.isLoading()) this.window.showInactive();
			this.change(true);
			return;
		}
		const area = (parent ? screen.getDisplayMatching(parent.getBounds()) : screen.getPrimaryDisplay()).workArea;
		const width = Math.min(920, Math.max(420, area.width - 60));
		const height = 166;
		const window = new BrowserWindow({
			x: area.x + Math.floor((area.width - width) / 2),
			y: area.y + area.height - height - 40,
			width, height,
			show: false, frame: false, transparent: true, backgroundColor: "#00000000",
			resizable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: false,
			fullscreenable: false, minimizable: false, maximizable: false,
			webPreferences: { preload: join(__dirname, "floating-preload.js"), sandbox: true, contextIsolation: true },
		});
		this.window = window;
		window.setAlwaysOnTop(true, "screen-saver");
		window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		window.webContents.on("will-navigate", event => event.preventDefault());
		window.webContents.once("did-finish-load", () => {
			this.send();
			if (this.visible) window.showInactive();
		});
		window.on("closed", () => { this.window = undefined; this.visible = false; this.change(false); });
		void window.loadFile(join(__dirname, "floating.html"));
		this.change(true);
	}

	hide() {
		this.visible = false;
		this.window?.hide();
		this.change(false);
	}

	destroy() { this.window?.destroy(); }

	update(state: State) {
		const last = state.cues[state.cues.length - 1];
		const caption = state.liveCaption;
		this.payload = {
			source: caption?.source ?? last?.text ?? "",
			translation: caption?.translation ?? last?.translation ?? "",
			pending: Boolean(caption),
		};
		this.send();
	}

	preview(source: string, translation: string) {
		this.payload = { source, translation, pending: false };
		this.send();
	}

	private send() {
		if (this.window && !this.window.isDestroyed() && !this.window.webContents.isLoading()) {
			this.window.webContents.send("echo:floating-captions", this.payload);
		}
	}
}
