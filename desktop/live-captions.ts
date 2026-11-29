import type { Cue } from "../meeting";
import type { CaptionView } from "./wire";

type Translate = (source: string, onDelta: (text: string) => void) => Promise<string>;

interface Item {
	id: string;
	source: string;
	translation: string;
	requested: string;
	settledSource: string;
	lastRequest: number;
	final?: Cue;
}

function normalized(text: string): string {
	return text.trim().replace(/[\s.!?,。！？、，…]+$/u, "");
}

function enoughSpeech(text: string): boolean {
	return (text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 2
		|| (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0) >= 4
		|| text.length >= 16;
}

export class LiveCaptions {
	private items = new Map<string, Item>();
	private visible?: Item;
	private localId = 0;
	private busy = false;
	private closed = false;
	private timer?: ReturnType<typeof setTimeout>;
	private retryAfter = 0;

	constructor(private translate: Translate, private onUpdate: (view?: CaptionView, force?: boolean) => void) {}

	partial(id: string, text: string) {
		const known = this.items.get(id);
		const source = text.trim();
		if (!source) {
			if (known && !known.final) {
				this.items.delete(id);
				if (this.visible === known) {
					this.visible = undefined;
					this.emit(true);
				}
			}
			return;
		}
		if (known?.final) return;
		const item = known ?? this.add(id);
		item.source = source;
		if (!known || !this.visible) this.visible = item;
		if (this.visible === item) this.emit();
		this.schedule();
	}

	final(cue: Cue, id = "local-" + ++this.localId) {
		const known = this.items.get(id);
		const item = known ?? this.add(id);
		item.source = cue.text;
		item.final = cue;
		if (normalized(cue.text) === item.settledSource) cue.translation = item.translation;
		if (!this.visible || (!known && this.visible.final)) this.visible = item;
		this.emit(true);
		this.schedule();
	}

	private add(id: string): Item {
		const item = { id, source: "", translation: "", requested: "", settledSource: "", lastRequest: 0 };
		this.items.set(id, item);
		if (this.items.size > 20) {
			for (const [key, entry] of this.items) {
				if (entry !== this.visible && entry !== item) {
					this.items.delete(key);
					break;
				}
			}
		}
		return item;
	}

	private emit(force = false) {
		const selected = this.visible;
		this.onUpdate(selected && {
			source: selected.source,
			translation: selected.translation,
			tentative: !selected.final,
			start: selected.final?.start,
		}, force);
	}

	private next() {
		const selected = this.visible;
		if (selected && this.wantsTranslation(selected)) return selected;
		for (const item of this.items.values()) {
			if (item.final && this.wantsTranslation(item)) return item;
		}
	}

	private wantsTranslation(item: Item) {
		const source = normalized(item.source);
		if (!source || source === item.requested) return false;
		if (item.final) return true;
		if (!enoughSpeech(source)) return false;
		return !item.requested || !source.startsWith(item.requested) || source.length - item.requested.length >= 5;
	}

	private schedule() {
		if (this.closed || this.busy || this.timer) return;
		const item = this.next();
		if (!item) return;
		const wait = Math.max(this.retryAfter, item.final ? 0 : item.lastRequest + 650) - Date.now();
		if (wait > 0) {
			this.timer = setTimeout(() => { this.timer = undefined; this.schedule(); }, wait);
			return;
		}
		this.busy = true;
		const source = item.source;
		const priorTranslation = item.translation;
		item.requested = normalized(source);
		item.lastRequest = Date.now();
		void this.translate(source, text => {
			if (this.closed || this.items.get(item.id) !== item) return;
			if (priorTranslation.startsWith(text) && text.length < priorTranslation.length) return;
			if (text.length < Math.min(priorTranslation.length, 8)) return;
			item.translation = text;
			if (this.visible === item) this.emit();
		}).then(text => {
			if (this.closed || this.items.get(item.id) !== item) return;
			item.translation = text;
			item.settledSource = normalized(source);
			if (item.final && normalized(item.final.text) === item.settledSource) item.final.translation = text;
			this.emit(true);
		}).catch(() => {
			this.retryAfter = Date.now() + 1800;
		}).finally(() => {
			this.busy = false;
			this.schedule();
		});
	}

	close(clear = true) {
		if (this.closed) return;
		this.closed = true;
		if (this.timer) clearTimeout(this.timer);
		this.items.clear();
		this.visible = undefined;
		if (clear) this.emit(true);
	}
}
