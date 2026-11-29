import { readFile } from "fs/promises";
import { join } from "path";

export async function readEchoEnv(override?: string): Promise<Record<string, string>> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	const files: string[] = [];
	if (process.platform === "win32" && process.env.LOCALAPPDATA) {
		files.push(join(process.env.LOCALAPPDATA, "EchoMeeting", "credentials.env"));
	}
	if (override) files.push(override);
	for (const file of files) {
		let text: string;
		try {
			text = await readFile(file, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)=(?:"([^"]*)"|'([^']*)'|([^\s#]*))/);
			if (match) env[match[1]] = match[2] ?? match[3] ?? match[4] ?? "";
		}
	}
	return env;
}
