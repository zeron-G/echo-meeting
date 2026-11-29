import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("subtitles", {
	onCaption(callback: (event: { source: string; translation: string; pending: boolean }) => void) {
		ipcRenderer.on("echo:floating-captions", (_event, caption) => callback(caption));
	},
	hide() { ipcRenderer.send("echo:hide-floating"); },
});
