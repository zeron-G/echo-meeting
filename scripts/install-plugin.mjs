import { access, copyFile, cp, mkdir, stat } from "node:fs/promises";
import { resolve, join, basename } from "node:path";
import { fileURLToPath } from "node:url";

const vaultPath = process.argv[2];
if (!vaultPath) {
	throw new Error("Usage: npm run install-plugin -- <Obsidian vault path> [config folder]");
}
const root = fileURLToPath(new URL("../", import.meta.url));
const config = resolve(vaultPath, process.argv[3] || ".obsidian");
if (!(await stat(config).catch(() => null))?.isDirectory()) {
	throw new Error("Open the vault in Obsidian first or supply its config folder.");
}

const plugin = join(config, "plugins", "echo-meeting");
const files = ["manifest.json", "main.js", "styles.css"];
await Promise.all(files.map(file => access(join(root, file))));
await mkdir(plugin, { recursive: true });
await Promise.all(files.map(file => copyFile(join(root, file), join(plugin, file))));
await cp(join(root, "py"), join(plugin, "py"), {
	recursive: true,
	filter: path => ![".venv", "__pycache__"].includes(basename(path)),
});
console.log("Installed Echo Meeting in " + plugin);
