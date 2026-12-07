// Tauri frontend build: renderer + bridge, with the Tauri CSP header replacing
// the Electron meta CSP (an inline meta would also apply and block Tauri's
// injected IPC script).
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

mkdirSync("dist-ui", { recursive: true });

const common = { bundle: true, minify: true, sourcemap: false, logLevel: "silent", target: "es2022" };

await esbuild.build({
  ...common,
  entryPoints: ["src/tauri/bridge.ts"],
  outfile: "dist-ui/bridge.js",
  platform: "browser",
  format: "iife",
});

await esbuild.build({
  ...common,
  entryPoints: ["src/renderer/renderer.ts"],
  outfile: "dist-ui/renderer.js",
  platform: "browser",
  format: "iife",
});

cpSync("src/renderer/styles.css", "dist-ui/styles.css");

const html = readFileSync("src/renderer/index.html", "utf8")
  .replace(/\s*<!-- SEC-2:[^]*?<meta http-equiv="Content-Security-Policy"[^>]*>/, "")
  .replace(
    '<script src="renderer.js"></script>',
    '<script src="bridge.js"></script>\n  <script src="renderer.js"></script>'
  );
writeFileSync("dist-ui/index.html", html);
console.log("ui ok");
