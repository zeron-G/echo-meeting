import { build } from "esbuild";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const outdir = resolve(".build/desktop");
await mkdir(outdir, { recursive: true });
await Promise.all([
	build({
		entryPoints: ["desktop/main.ts", "desktop/preload.ts", "desktop/floating-preload.ts"],
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node22",
		external: ["electron"],
		outdir,
	}),
	build({
		entryPoints: ["desktop/renderer.ts", "desktop/floating-renderer.ts"],
		bundle: true,
		platform: "browser",
		target: "chrome120",
		outdir,
	}),
	cp("desktop/index.html", resolve(outdir, "index.html")),
	cp("desktop/desktop.css", resolve(outdir, "desktop.css")),
	cp("desktop/floating.html", resolve(outdir, "floating.html")),
	cp("desktop/floating.css", resolve(outdir, "floating.css")),
	writeFile(resolve(outdir, "package.json"), JSON.stringify({
		name: "echo-meeting-desktop", productName: "Echo Meeting", version: "0.4.0", main: "main.js",
	})),
]);
