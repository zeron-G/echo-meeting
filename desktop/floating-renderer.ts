declare global {
	interface Window {
		subtitles: {
			onCaption(callback: (caption: { source: string; translation: string; pending: boolean }) => void): void;
			hide(): void;
		};
	}
}
export {};

const source = document.getElementById("source")!;
const translation = document.getElementById("translation")!;
document.getElementById("hide")!.onclick = () => window.subtitles.hide();

window.subtitles.onCaption(caption => {
	source.textContent = caption.source || "正在聆听…";
	const pending = caption.pending && !caption.translation;
	translation.hidden = !caption.translation && !pending;
	translation.classList.toggle("pending", pending);
	translation.textContent = caption.translation || (pending ? "翻译中…" : "");
});
