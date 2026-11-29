import { contextBridge, ipcRenderer } from "electron";
import type { DesktopAPI } from "./wire";

const api: DesktopAPI = {
	state: () => ipcRenderer.invoke("echo:state"),
	history: () => ipcRenderer.invoke("echo:history"),
	open: id => ipcRenderer.invoke("echo:open", id),
	importMedia: options => ipcRenderer.invoke("echo:import", options),
	reprocess: options => ipcRenderer.invoke("echo:reprocess", options),
	prepare: provider => ipcRenderer.invoke("echo:prepare", provider),
	start: (mime, offset, options, inputs) => ipcRenderer.invoke("echo:start", mime, offset, options, inputs),
	pcm: (id, data) => ipcRenderer.send("echo:pcm", id, data),
	playbackDevices: () => ipcRenderer.invoke("echo:playback-devices"),
	setFloating: visible => ipcRenderer.invoke("echo:set-floating", visible),
	sendPlaybackCaption: (source, translation) => ipcRenderer.send("echo:playback-caption", source, translation),
	append: (id, data) => ipcRenderer.invoke("echo:append", id, data),
	stop: id => ipcRenderer.invoke("echo:stop", id),
	showFiles: () => ipcRenderer.invoke("echo:showFiles"),
	onState(listener) { ipcRenderer.on("echo:state", (_event, state) => listener(state)); },
	onCloseRecording(listener) { ipcRenderer.on("echo:closeRecording", () => listener()); },
	onSystemPCM(listener) { ipcRenderer.on("echo:system-audio", (_event, data) => listener(data)); },
	onFloating(listener) { ipcRenderer.on("echo:floating-visible", (_event, visible) => listener(visible)); },
};
contextBridge.exposeInMainWorld("echo", api);
