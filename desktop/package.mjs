import { spawnSync, execFileSync } from "node:child_process";
import { cp, mkdir, readFile, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

if (process.platform !== "win32") throw new Error("Use a Windows machine to create the Windows desktop package.");
const require = createRequire(import.meta.url);
const electron = require("electron");
const python = process.env.ECHO_MEETING_PYTHON || resolve("py/.venv/Scripts/python.exe");
const base = execFileSync(python, ["-I", "-c", "import sys; print(sys.base_prefix)"], { encoding: "utf8" }).trim();
const { productName, version } = JSON.parse(await readFile(".build/desktop/package.json", "utf8"));
const output = resolve(".build", productName + " " + version);
const resources = join(output, "resources");
const runtime = join(resources, "python");

await mkdir(resources, { recursive: true });
await cp(dirname(electron), output, { recursive: true });
await cp(resolve(".build/desktop"), join(resources, "app"), { recursive: true });
await cp(resolve("py"), join(resources, "py"), {
	recursive: true,
	filter: path => !path.split(/[\\/]/).some(name => name === ".venv" || name === "__pycache__"),
});
await cp(base, runtime, { recursive: true, dereference: true });
const install = spawnSync("uv", ["pip", "install", "--python", python, "--target", join(runtime, "Lib", "site-packages"),
	"-r", "py/requirements-desktop.txt"], { stdio: "inherit", windowsHide: true });
if (install.error || install.status !== 0) throw new Error("Failed to package the Python dependencies.");
await cp("LICENSE", join(output, "LICENSE.EchoMeeting"));
await rename(join(output, "electron.exe"), join(output, "Echo Meeting.exe"));
console.log("Launch " + join(output, "Echo Meeting.exe"));
