#!/usr/bin/env node
// Tauri smoke test: drives the real app from the built .deb under Xvfb with synthetic
// X input (xtool.c) and verifies the UI by OCR (tesseract) plus on-disk state.
//
//   node smoke.mjs [--deb <path>] [--steps N] [--keep] [--display :N]
//
// Covers: start screen, scan (quick-dir), type + ebook grouping, organize
// (confirm dialog, files move, history log), undo (files restored, UNDONE lines),
// settings dialog + autostart .desktop, auto-organize watcher (file moved + auto
// history), single-instance exit on a private D-Bus, two-step close handshake.
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { load, solidRects, outlinedRects, BLUE, BORDER } from "./bmp.mjs";
import { words, findPhrase, center, allText } from "./ocr.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const BUNDLE_DIR = join(ROOT, "src-tauri", "target", "release", "bundle", "deb");
const DEB = process.argv.includes("--deb")
  ? process.argv[process.argv.indexOf("--deb") + 1]
  : (() => { // newest deb in the bundle dir (version-agnostic)
      const debs = readdirSync(BUNDLE_DIR).filter((f) => f.endsWith(".deb"));
      if (!debs.length) throw new Error(`no .deb in ${BUNDLE_DIR} — run npm run dist:tauri first`);
      return join(BUNDLE_DIR, debs.sort().at(-1));
    })();
const MAX_STEPS = process.argv.includes("--steps") ? parseInt(process.argv[process.argv.indexOf("--steps") + 1], 10) : 99;
const KEEP = process.argv.includes("--keep");
const DISPLAY = process.argv.includes("--display") ? process.argv[process.argv.indexOf("--display") + 1] : ":97";
const SHOTS = join(HERE, "shots");
rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

// calibrated offsets OCR cannot see (icon buttons, select position)
const K = {
  settingsBtn: null, // ⚙ toolbar button — calibrated after first scan screenshot
  selectCenter: null, // group-mode <select> position — recorded from the "By type" OCR box
};

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) process.exitCode = 1;
}
async function until(fn, ms, what) {
  const t0 = Date.now();
  let lastErr = null;
  while (Date.now() - t0 < ms) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(200);
  }
  throw new Error(`timeout waiting for ${what}${lastErr ? ` (${lastErr.message})` : ""}`);
}
const sh = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: "utf8" }); } catch { return ""; } };
const XTOOL = join(HERE, "xtool");
const x = (op, ...args) => sh(XTOOL, [DISPLAY, op, ...args.map(String)]);

// ---------- sandbox ----------
const HOME = join(tmpdir(), `fo-smoke-${Date.now()}`);
const CFG = join(HOME, ".config");
const APPCFG = join(CFG, "File Organizer");
for (const d of [join(HOME, "Desktop"), join(HOME, "Documents"), join(HOME, "Downloads"), join(HOME, "Pictures"), join(HOME, "Music"), join(HOME, "Videos"), join(HOME, "AutoIn"), join(APPCFG, "history", "auto"), join(CFG, "autostart")])
  mkdirSync(d, { recursive: true });
// the `dirs` crate needs user-dirs.dirs to expose Desktop/Downloads/… as quick dirs
writeFileSync(join(CFG, "user-dirs.dirs"), [
  'XDG_DESKTOP_DIR="$HOME/Desktop"',
  'XDG_DOWNLOAD_DIR="$HOME/Downloads"',
  'XDG_DOCUMENTS_DIR="$HOME/Documents"',
  'XDG_PICTURES_DIR="$HOME/Pictures"',
  'XDG_MUSIC_DIR="$HOME/Music"',
  'XDG_VIDEOS_DIR="$HOME/Videos"',
].join("\n") + "\n");

const downloads = join(HOME, "Downloads");
const stubs = {
  "manual.pdf": "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n",
  "notes.txt": "meeting notes\n",
  "todo.txt": "buy milk\n",
  "photo.jpg": "\xff\xd8\xff\xe0JFIFstub",
  "song.mp3": "ID3stub",
};
for (const [name, content] of Object.entries(stubs)) writeFileSync(join(downloads, name), content);

const epub = (file, subjects, title, author, publisher) => {
  const opf = `<?xml version="1.0"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">\n<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">\n<dc:title>${title}</dc:title>\n<dc:creator>${author}</dc:creator>\n<dc:publisher>${publisher}</dc:publisher>\n${subjects.map((s) => `<dc:subject>${s}</dc:subject>`).join("")}\n<dc:language>en</dc:language>\n<dc:identifier id="id">urn:uuid:smoke</dc:identifier>\n</metadata>\n<manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/></manifest>\n<spine><itemref idref="ncx"/></spine>\n</package>`;
  execFileSync("python3", ["-c", `
import zipfile
z = zipfile.ZipFile(${JSON.stringify(join(downloads, file))}, "w")
z.writestr(zipfile.ZipInfo("mimetype"), "application/epub+zip", zipfile.ZIP_STORED)
z.writestr("META-INF/container.xml", '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>')
z.writestr("OEBPS/content.opf", ${JSON.stringify(opf)})
z.close()
`]);
};
epub("war_and_peace.epub", ["Fiction"], "War and Peace", "Leo Tolstoy", "Vintage Classics");
epub("clean_code.epub", ["Programming", "Software"], "Clean Code", "Robert C. Martin", "Prentice Hall");

// pre-seed a disabled auto rule: watch AutoIn → AutoIn/organized, ext=pdf → PDFs/
writeFileSync(join(APPCFG, "auto-rules.json"), JSON.stringify([{
  id: "a-smoke", src: join(HOME, "AutoIn"), dest: join(HOME, "AutoIn", "organized"),
  rules: [{ id: "r1", field: "ext", condition: "is", value: "pdf", dest: "PDFs", on: true }], on: false,
}], null, 2));

// ---------- extract the deb ----------
const PREFIX = join(HOME, "deb");
mkdirSync(PREFIX, { recursive: true });
execFileSync("dpkg-deb", ["-x", DEB, PREFIX]);
const BIN = join(PREFIX, "usr", "bin", "file-organizer");
if (!existsSync(BIN)) { console.error(`no binary at ${BIN}`); process.exit(2); }

// ---------- Xvfb + app ----------
// stale processes from an aborted run on the same display would own the window we find
sh("pkill", ["-f", `Xvfb ${DISPLAY}`]);
sh("pkill", ["-f", "usr/bin/file-organizer"]); // any leftover deb-extracted instance
await sleep(300);

const xvfb = spawn("Xvfb", [DISPLAY, "-screen", "0", "1280x820x24", "-nolisten", "tcp"], { stdio: "ignore" });
await sleep(400);

const env = {
  ...process.env,
  DISPLAY, HOME, XDG_CONFIG_HOME: CFG, XDG_DATA_HOME: join(HOME, ".local", "share"),
  XDG_CACHE_HOME: join(HOME, ".cache"), GDK_BACKEND: "x11",
  WEBKIT_DISABLE_COMPOSITING_MODE: "1", NO_AT_BRIDGE: "1", GSETTINGS_BACKEND: "memory",
};
// private D-Bus session: keeps single-instance/tray off the user's real session bus,
// and lets the single-instance step spawn a second instance against the same bus.
const busAddrFile = join(HOME, "bus-address");
const runScript = join(HOME, "run.sh");
writeFileSync(runScript, `#!/bin/sh\necho "$DBUS_SESSION_BUS_ADDRESS" > ${JSON.stringify(busAddrFile)}\nexec ${JSON.stringify(BIN)}\n`);
const app = spawn("dbus-run-session", ["--", "/bin/sh", runScript], { env, cwd: PREFIX, stdio: ["ignore", "pipe", "pipe"] });
let appLog = "";
app.stdout.on("data", (d) => (appLog += d));
app.stderr.on("data", (d) => (appLog += d));

let win = null, winId = 0;
function shot(name, id = winId) { x("shot", id, join(SHOTS, name)); }
function click([cx, cy]) { x("click", winId, cx, cy); }
function clickOn(id, [cx, cy]) { x("click", id, cx, cy); }
const listWindows = () => x("list").trim().split("\n").filter(Boolean).map((l) => {
  const [id, wx, wy, ww, wh, ...name] = l.split(" ");
  return { id: +id, x: +wx, y: +wy, w: +ww, h: +wh, name: name.join(" ") };
});

// wait until the window shows real content (accent-blue primary button rendered)
async function paintedShot(name, ms = 30000) {
  for (let i = 0; i < ms / 300; i++) {
    shot(name);
    try {
      const img = load(join(SHOTS, name));
      if (solidRects(img, BLUE).some((r) => r.w > 60 && r.h > 25)) return img;
    } catch { /* not mapped/painted yet */ }
    await sleep(300);
  }
  throw new Error(`window never painted (${name})`);
}
// shot + OCR, retrying until the phrase appears (returns its box)
async function untilPhrase(name, phrase, ms, box) {
  return until(async () => {
    shot(name);
    try {
      const ws = words(join(SHOTS, name));
      return findPhrase(ws, phrase, { box });
    } catch { return null; }
  }, ms, `phrase "${phrase}"`);
}
async function readUI(name) { shot(name); return words(join(SHOTS, name)); }

const steps = [];
const step = (name, fn) => steps.push({ name, fn });

step("app window appears (1280x820)", async () => {
  win = await until(() => listWindows().find((w) => w.name === "File Organizer" && w.w >= 1200), 30000, "main window");
  winId = win.id;
  if (win.x || win.y) x("move", winId, 0, 0);
  const img = await paintedShot("01-start-screen.bmp");
  const ws = words(join(SHOTS, "01-start-screen.bmp"));
  check("window is 1280x820", win.w === 1280 && win.h === 820, `${win.w}x${win.h}`);
  check("start screen shows quick dirs", !!findPhrase(ws, "Pick a folder"), allText(ws).slice(0, 120));
});

step("scan Downloads via quick-dir button", async () => {
  const ws = await readUI("01b-start.bmp");
  const dl = findPhrase(ws, "Downloads");
  if (!dl) { check("Downloads quick-dir visible", false, allText(ws).slice(0, 200)); return; }
  click(center(dl));
  await untilPhrase("02-scan-type.bmp", "By type", 20000, [0, 0, 1280, 60]);
  const ws2 = words(join(SHOTS, "02-scan-type.bmp"));
  check("app screen shows scanned folder toolbar", ws2.some((w) => w.text === "Subfolders" && w.y < 60), "");
  check("legend shows type groups (pdf/text/photo/audio/ebook)",
    ["pdf", "text", "photo", "audio", "ebook"].every((g) => ws2.some((w) => w.text === g && w.x < 340)),
    "");
});

step("group by ebook details", async () => {
  const ws = await readUI("02b-type.bmp");
  const sel = findPhrase(ws, "By type", { box: [0, 0, 1280, 60] });
  if (!sel) { check("group-mode select found", false, allText(ws).slice(0, 120)); return; }
  K.selectCenter = center(sel); // reuse when its text changes (ebook mode OCRs poorly)
  const before = listWindows().map((w) => w.id);
  click(center(sel));
  const popup = await until(() => listWindows().filter((w) => !before.includes(w.id) && w.w > 80 && w.h > 80)[0], 5000, "select popup");
  await sleep(300);
  shot("03-select-popup.bmp", popup.id);
  const pw = words(join(SHOTS, "03-select-popup.bmp"));
  const opt = findPhrase(pw, "By ebook details");
  if (!opt) { check("popup lists ebook mode", false, allText(pw)); return; }
  clickOn(popup.id, center(opt));
  const genre = await until(async () => {
    shot("04-ebook-groups.bmp");
    try { return findPhrase(words(join(SHOTS, "04-ebook-groups.bmp")), "Literary Fiction"); } catch { return null; }
  }, 60000, "ebook genre groups"); // catalogs may be consulted
  const ws4 = words(join(SHOTS, "04-ebook-groups.bmp"));
  check("ebook genre groups rendered (Literary Fiction + Technology & Computing)",
    !!findPhrase(ws4, "Literary Fiction") && !!findPhrase(ws4, "Technology & Computing"), "");
});

step("back to type grouping", async () => {
  if (!K.selectCenter) { check("select position recorded", false, ""); return; }
  const before = listWindows().map((w) => w.id);
  click(K.selectCenter);
  const popup = await until(() => listWindows().filter((w) => !before.includes(w.id) && w.w > 80 && w.h > 80)[0], 5000, "select popup");
  await sleep(250);
  shot("03b-select-popup.bmp", popup.id);
  const opt = findPhrase(words(join(SHOTS, "03b-select-popup.bmp")), "By type");
  if (!opt) { check("popup lists type mode", false, ""); return; }
  clickOn(popup.id, center(opt));
  await untilPhrase("05-back-to-type.bmp", "pdf", 20000, [0, 60, 340, 820]);
  check("type grouping restored", true, "");
});

// primary buttons (white-on-blue) are invisible to tesseract — find them by color
async function blueButton(name, box, { minW = 50, minH = 24 } = {}) {
  shot(name);
  const img = load(join(SHOTS, name));
  return solidRects(img, BLUE).find((r) => r.w >= minW && r.h >= minH && r.x >= box[0] && r.y >= box[1] && r.x + r.w <= box[2] && r.y + r.h <= box[3]) || null;
}

step("organize (confirm dialog + move + history)", async () => {
  const btn = await until(() => blueButton("05b-type.bmp", [0, 0, 1280, 60]), 10000, "Organize button");
  click(center(btn));
  // dialog is centered; exclude the chart pane (donut arcs share the accent blue)
  const go = await until(() => blueButton("06-confirm-dialog.bmp", [330, 100, 1280, 780]), 10000, "confirm dialog Do-it button");
  const ws6 = words(join(SHOTS, "06-confirm-dialog.bmp"));
  const txt6 = allText(ws6);
  check("confirm dialog lists all 5 type destinations",
    ["pdf", "text", "photo", "audio", "ebook"].every((g) => txt6.includes(g)), txt6.slice(0, 120));
  click(center(go));
  const histDir = join(APPCFG, "history", "Downloads"); // history/<folder leaf>/<stamp>.txt
  await until(() => readdirSync(histDir).some((f) => f.endsWith(".txt")), 15000, "history file");
  await untilPhrase("07-organized.bmp", "organized", 10000, [0, 780, 1280, 820]);
  const moved = ["pdf/manual.pdf", "text/notes.txt", "text/todo.txt", "photo/photo.jpg", "audio/song.mp3", "ebook/war_and_peace.epub", "ebook/clean_code.epub"]
    .filter((rel) => existsSync(join(downloads, rel)));
  check("7 files moved into type folders", moved.length === 7, moved.join(", "));
  const hist = readdirSync(join(APPCFG, "history", "Downloads")).filter((f) => f.endsWith(".txt"));
  const log = readFileSync(join(APPCFG, "history", "Downloads", hist[0]), "utf8");
  check("history log has 7 ORGANIZED lines", (log.match(/^ORGANIZED/gm) || []).length === 7, hist[0]);
});

step("undo reverts everything", async () => {
  const ws = await readUI("07b-organized.bmp");
  const btn = findPhrase(ws, "Undo", { box: [0, 0, 1280, 60] });
  click(center(btn));
  await untilPhrase("08-undo-dialog.bmp", "undone", 10000); // row text: "<file> — 7 ops, 0 undone"
  await sleep(400);
  const ws8 = words(join(SHOTS, "08-undo-dialog.bmp"));
  // the run row reads "<file> — 7 ops, 0 undone [Undo] [🗑]": find its Undo button
  const n = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const row = ws8.find((w) => n(w.text) === "undone");
  const rowBtn = row ? ws8.find((w) => n(w.text) === "undo" && Math.abs(w.y - row.y) < 12 && w.y > 100) : null;
  if (!rowBtn) { check("history row Undo button found", false, allText(ws8).slice(0, 200)); return; }
  check("history row shows 7 ops, 0 undone", !!ws8.find((w) => w.text === "7"), "");
  click(center(rowBtn));
  await until(() => existsSync(join(downloads, "notes.txt")), 15000, "notes.txt restored");
  await untilPhrase("09-undone.bmp", "Reverted", 10000, [0, 780, 1280, 820]);
  const restored = ["manual.pdf", "notes.txt", "todo.txt", "photo.jpg", "song.mp3", "war_and_peace.epub", "clean_code.epub"]
    .filter((f) => existsSync(join(downloads, f)));
  check("all 7 files restored to Downloads", restored.length === 7, restored.join(", "));
  const hist = readdirSync(join(APPCFG, "history", "Downloads")).filter((f) => f.endsWith(".txt"));
  const log = readFileSync(join(APPCFG, "history", "Downloads", hist[0]), "utf8");
  check("history log has 7 UNDONE lines", (log.match(/^UNDONE/gm) || []).length === 7);
});

step("settings dialog + autostart toggle", async () => {
  if (K.settingsBtn) {
    click(K.settingsBtn);
  } else {
    // estimate ⚙ from the "Auto" toolbar button (Rules→Auto spacing pattern), then verify
    const ws = await readUI("09b-undone.bmp");
    const rulesB = findPhrase(ws, "Rules", { box: [0, 0, 1280, 60] });
    const autoB = findPhrase(ws, "Auto", { box: [0, 0, 1280, 60] });
    if (!rulesB || !autoB) { check("toolbar buttons located", false, ""); return; }
    const gap = center(autoB)[0] - center(rulesB)[0]; // ≈ (text+padding widths) + 8
    click([center(autoB)[0] + gap, center(autoB)[1]]);
  }
  const theme = await untilPhrase("10-settings-dialog.bmp", "Start automatically at login", 10000);
  const ws10 = words(join(SHOTS, "10-settings-dialog.bmp"));
  check("settings dialog rendered", !!findPhrase(ws10, "Settings") && !!findPhrase(ws10, "Theme"), "");
  // checkbox sits just left of its label text (measured: label.x - 12 is its center)
  click([theme.x - 12, theme.y + (theme.h >> 1)]);
  await sleep(600);
  shot("11-autostart-on.bmp");
  const autostart = readdirSync(join(CFG, "autostart"));
  check("autostart .desktop written", autostart.some((f) => f.endsWith(".desktop")), autostart.join(", "));
  // the Close button is white-on-blue (OCR-invisible) — dialogs close on Escape
  x("key", winId, "Escape");
  // dialog closed ⟺ the toolbar Organize button is full accent blue again (backdrop dims it while open)
  await until(async () => {
    shot("11c-settings-closed.bmp");
    try { return solidRects(load(join(SHOTS, "11c-settings-closed.bmp")), BLUE).some((r) => r.y < 60 && r.h > 20); } catch { return false; }
  }, 5000, "settings dialog to close");
});

step("auto-organize watcher moves a new file", async () => {
  const ws = await readUI("11b-main.bmp");
  let btn = findPhrase(ws, "Auto", { box: [0, 0, 1280, 60] });
  if (!btn) {
    // fallback: Auto is the rightmost outlined toolbar button (Undo/Rules/Auto)
    const rects = outlinedRects(load(join(SHOTS, "11b-main.bmp")), [900, 4, 1280, 46], { minHeight: 24, maxHeight: 36, minWidth: 40 });
    if (rects.length) btn = rects[rects.length - 1];
  }
  if (!btn) { check("Auto toolbar button located", false, allText(ws).slice(0, 200)); return; }
  click(center(btn));
  await untilPhrase("12-auto-dialog.bmp", "Watch", 10000); // "Watch folders and…" description
  await sleep(400);
  shot("12b-auto-dialog.bmp");
  // the row (grid 1fr 1fr 60px 40px 70px) sits between the description and
  // "+ Add auto rule"; its checkbox is the only #cdcdcd-bordered square there
  const img = load(join(SHOTS, "12b-auto-dialog.bmp"));
  const addWord = words(join(SHOTS, "12b-auto-dialog.bmp")).find((w) => w.text === "Add");
  const rowBand = [330, 372, 870, (addWord ? addWord.y : 445) - 4];
  const boxes = outlinedRects(img, rowBand, { minHeight: 8, maxHeight: 22, minWidth: 8, color: [205, 205, 205] });
  const cb = boxes.filter((r) => r.w >= 8 && r.w <= 22 && r.h >= 8 && r.h <= 22)[0];
  if (!cb) { check("auto rule row + checkbox located", false, JSON.stringify(boxes)); return; }
  check("auto rule row rendered from persisted rules", true, "");
  click(center(cb));
  await sleep(250);
  const save = await until(() => blueButton("13-auto-saving.bmp", [330, 100, 1280, 780]), 10000, "Save & run button");
  click(center(save));
  await untilPhrase("13b-auto-saved.bmp", "Auto rules saved", 10000, [0, 780, 1280, 820]);
  writeFileSync(join(HOME, "AutoIn", "invoice.pdf"), "%PDF-1.4 smoke\n");
  await until(() => existsSync(join(HOME, "AutoIn", "organized", "PDFs", "invoice.pdf")), 15000, "auto move");
  shot("14-auto-moved.bmp");
  check("watched file moved to organized/PDFs/", existsSync(join(HOME, "AutoIn", "organized", "PDFs", "invoice.pdf")));
  const autoHist = join(APPCFG, "history", "auto", "auto-organize.txt");
  check("auto history logged", existsSync(autoHist) && readFileSync(autoHist, "utf8").includes("invoice.pdf"));
});

step("single-instance: second launch exits", async () => {
  const t0 = Date.now();
  const bus = readFileSync(busAddrFile, "utf8").trim();
  const code = await new Promise((res) => {
    const second = spawn(BIN, [], { env: { ...env, DBUS_SESSION_BUS_ADDRESS: bus }, cwd: PREFIX, stdio: "ignore" });
    second.on("exit", (c) => res(c));
  });
  check("second instance exits immediately", Date.now() - t0 < 5000, `exit ${code} after ${Date.now() - t0}ms`);
});

step("two-step close handshake", async () => {
  x("close", winId); // WM_DELETE_WINDOW → app-close event → renderer calls confirmClose
  const code = await new Promise((res) => app.on("exit", res));
  check("app exited on close", code === 0, `exit ${code}`);
});

// ---------- run ----------
try {
  for (let i = 0; i < steps.length && i < MAX_STEPS; i++) {
    console.log(`\n== step ${i + 1}: ${steps[i].name}`);
    await steps[i].fn();
  }
} catch (e) {
  check(`aborted: ${e.message}`, false);
  try { shot("99-abort.bmp"); } catch {}
} finally {
  if (!KEEP) {
    try {
      if (app.exitCode === null) {
        app.kill("SIGKILL");
        sh("pkill", ["-f", BIN]); // dbus-run-session can orphan the app child
      }
    } catch {}
    xvfb.kill("SIGKILL");
    await sleep(200);
    if (appLog.trim()) writeFileSync(join(SHOTS, "app-stderr.log"), appLog);
    rmSync(HOME, { recursive: true, force: true });
  } else {
    console.log(`sandbox kept: ${HOME}`);
  }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed ? failed + " FAILED" : "ALL PASS"} — ${results.length - failed}/${results.length} checks${failed ? " (see FAIL lines above)" : ""}`);
process.exit(failed ? 1 : 0);
