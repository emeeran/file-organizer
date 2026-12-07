// esbuild bundler: main (node), preload (cjs), renderer (browser iife)
import * as esbuild from "esbuild";
import { cpSync, mkdirSync } from "node:fs";

mkdirSync("dist", { recursive: true });

const common = { bundle: true, minify: false, sourcemap: "inline", logLevel: "silent" };

await esbuild.build({
  ...common,
  entryPoints: ["src/main/main.ts"],
  outfile: "dist/main.js",
  platform: "node",
  format: "cjs",
  external: ["electron", "pdf-parse", "mammoth", "pdf-parse/lib/pdf-parse.js"],
});

await esbuild.build({
  ...common,
  entryPoints: ["src/preload/preload.ts"],
  outfile: "dist/preload.js",
  platform: "node",
  format: "cjs",
  external: ["electron"],
});

await esbuild.build({
  ...common,
  entryPoints: ["src/renderer/renderer.ts"],
  outfile: "dist/renderer.js",
  platform: "browser",
  format: "iife",
});

cpSync("src/renderer/index.html", "dist/index.html");
cpSync("src/renderer/styles.css", "dist/styles.css");
console.log("build ok");
