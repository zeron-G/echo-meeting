export interface Cue {
	start: number;
	end: number;
	text: string;
	speaker?: string;
	translation?: string;
}

export type TextRunner = (args: string[], input: string) => Promise<string>;

export const MEDIA_FORMATS = "mp4,m4v,mov,mkv,webm,avi,mpeg,mpg,ts,mp3,m4a,aac,wav,flac,ogg,opus,wma,m4b";
export const MEDIA_EMBED = new RegExp("!\\[\\[([^\\]#|]+\\.(?:" + MEDIA_FORMATS.replace(/,/g, "|") + "))(?:[|#][^\\]]*)?\\]\\]", "i");

export function isMedia(filename: string): boolean {
	return MEDIA_FORMATS.split(",").includes(filename.split(".").pop()?.toLowerCase() ?? "");
}

function clock(seconds: number, fractions = false): string {
	const ms = Math.max(0, Math.round(seconds * 1000));
	const fields = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60];
	const hhmmss = fields.map(value => value.toString().padStart(2, "0")).join(":");
	return fractions ? hhmmss + "." + (ms % 1000).toString().padStart(3, "0") : hhmmss;
}

function label(cue: Cue): string {
	return "[" + clock(cue.start) + "] " + (cue.speaker ? cue.speaker + " " : "");
}

export function transcript(cues: Cue[]): string {
	return cues.map(cue => label(cue) + cue.text.replace(/\s+/g, " ")).join("\n");
}

export function noteCaptions(cues: Cue[]): string {
	const escape = (text: string) => text.replace(/[\\[\]<>!*_$#|]/g, "\\$&").replace(/\s+/g, " ");
	return cues.map(cue => {
		const source = "> **" + clock(cue.start) + "** " + escape((cue.speaker ? cue.speaker + " · " : "") + cue.text);
		return cue.translation ? source + "\n>\n> " + escape(cue.translation) : source;
	}).join("\n\n");
}

export function vtt(cues: Cue[]): string {
	const escape = (s: string) => s.replace(/\s+/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return "WEBVTT\n\n" + cues.map((cue, index) => {
		const next = cues[index + 1];
		const end = next && next.start > cue.start + .001 ? Math.min(cue.end, next.start) : cue.end;
		const lines = [(cue.speaker ? cue.speaker + " · " : "") + cue.text, cue.translation].filter(
			(line): line is string => Boolean(line)
		);
		return clock(cue.start, true) + " --> " + clock(Math.max(cue.start + .001, end), true) + "\n" + lines.map(escape).join("\n");
	}).join("\n\n") + "\n";
}

export async function translateCues(
	cues: Cue[], run: TextRunner, model: string, languageA: string, languageB: string,
): Promise<void> {
	const request = JSON.stringify({
		languageA, languageB, rows: cues.map((cue, id) => ({ id, text: cue.text })),
	});
	const output = JSON.parse(await run(["--translate", "--model", model], request)) as {
		id: number; translation: string;
	}[];
	if (!Array.isArray(output) || output.length !== cues.length) throw new Error("Translation count mismatch.");
	const result = new Map(output.map(item => [item.id, item.translation]));
	if (cues.some((_, id) => typeof result.get(id) !== "string" || !result.get(id)?.trim())) {
		throw new Error("Translation IDs did not match the captions.");
	}
	cues.forEach((cue, id) => { cue.translation = result.get(id)?.trim(); });
}
