import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, shell, type IpcMainInvokeEvent } from "electron";
import path from "node:path";
import { promises as fs } from "node:fs";
import { scanDir, groupFiles } from "./scan";
import { organize, previewPlan } from "./organize";
import { listHistory, readHistoryFile, undoHistoryFile, deleteHistoryFile, clearHistory } from "./history";
import { matchRules, normalizeRules, isAbsoluteDest, staticPrefix, type RulesConfig, type RuleCtx } from "./rules";
import { SettingsStore, normalizeSettings } from "./settings";
import { contentGroup, contentText } from "./extract";
import { readExif, photoGroup, audioGroup } from "./exif";
import { readTags, tagsGroup } from "./tags";
import { groupEbooks, type BookMode } from "./ebook";
import { Catalog } from "./catalog";
import { AutoOrganizer, isInside, type AutoRule } from "./auto";
import { Telemetry } from "./telemetry";
import type { AppSettings, FileInfo } from "./types";

// Single-instance lock check must run before anything else, but `start()` is
// invoked at the bottom of the module so every declaration above is initialized.
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

let main_window: BrowserWindow | null = null;
let tray: Tray | null = null;
let forceClose = false;
let autoOrganizer: AutoOrganizer | null = null;

const appRoot = app.getAppPath();
const userDataPath = () => app.getPath("userData");
const historyRoot = () => path.join(userDataPath(), "history");
const settingsStore = new SettingsStore(path.join(userDataPath(), "settings.json"));
// cached catalog answers for "By ebook genre"
const catalog = new Catalog(path.join(userDataPath(), "catalog-cache.json"));

let cachedSettings: AppSettings | null = null;
async function getSettings(): Promise<AppSettings> {
  if (!cachedSettings) cachedSettings = await settingsStore.load();
  return cachedSettings;
}
async function setSettings(s: AppSettings): Promise<void> {
  const clean = normalizeSettings(s);
  cachedSettings = clean;
  await settingsStore.save(clean);
  applyAutostart(clean);
}

function applyAutostart(s: AppSettings): void {
  try {
    app.setLoginItemSettings({ openAtLogin: s.autostart });
  } catch { /* unsupported platform */ }
}

const telemetry = new Telemetry({
  isEnabled: () => cachedSettings?.telemetry ?? false,
  get logFile() {
    return path.join(userDataPath(), "events.log");
  },
});

async function loadRules(): Promise<RulesConfig> {
  try {
    return normalizeRules(JSON.parse(await fs.readFile(path.join(userDataPath(), "rules.json"), "utf8")));
  } catch {
    return { version: 1, combine: "or", dirsFromRules: false, rules: [] };
  }
}

async function saveRules(cfg: RulesConfig): Promise<void> {
  await fs.mkdir(userDataPath(), { recursive: true });
  const file = path.join(userDataPath(), "rules.json");
  await fs.writeFile(`${file}.tmp`, JSON.stringify(cfg, null, 2), "utf8");
  await fs.rename(`${file}.tmp`, file);
}

function ruleCtx(): RuleCtx {
  return {
    exif: (f) => readExif(appRoot, f),
    tags: (f) => readTags(f),
    content: (f) => contentText(f),
  };
}

function autoCtx(): RuleCtx {
  return { exif: (f) => readExif(appRoot, f), tags: (f) => readTags(f), content: (f) => contentText(f) };
}

function ensureAutoOrganizer(): AutoOrganizer {
  if (!autoOrganizer) {
    autoOrganizer = new AutoOrganizer({
      appRoot,
      storeFile: path.join(userDataPath(), "auto-rules.json"),
      sameName: () => cachedSettings?.sameName ?? "suffix",
      move: () => cachedSettings?.move ?? true,
      sanitizeNames: () => cachedSettings?.sanitizeNames ?? false,
      ctx: autoCtx,
    });
    autoOrganizer.onChange = (ev) => {
      if (main_window && !main_window.isDestroyed()) main_window.webContents.send("auto-event", ev);
    };
  }
  return autoOrganizer;
}

/** Start every enabled auto rule; one bad rule (missing folder…) never stops the others. */
async function startAutoRules(rules: AutoRule[]): Promise<{ id: string; error: string }[]> {
  const ao = ensureAutoOrganizer();
  const errors: { id: string; error: string }[] = [];
  for (const rule of rules.filter((r) => r.on)) {
    try {
      await ao.start(rule, autoHistoryFile);
      await telemetry.record("auto-started");
    } catch (e) {
      errors.push({ id: rule.id, error: String((e as Error).message) });
    }
  }
  return errors;
}

// ---------- IPC input checks: the renderer is not trusted with arbitrary paths ----------

class BadRequest extends Error {}
const isStr = (v: unknown): v is string => typeof v === "string";
const absPath = (v: unknown, what: string): string => {
  if (!isStr(v) || !v || !path.isAbsolute(v) || v.includes("\0")) throw new BadRequest(`${what}: absolute path expected`);
  return path.resolve(v);
};

let current: { dir: string; files: FileInfo[]; byPath: Map<string, FileInfo> } | null = null;
let cancelGen = 0; // bumped by "op:cancel": running loops compare against the value they started with

class Cancelled extends Error {
  constructor() {
    super("Cancelled");
  }
}

function scanned(): NonNullable<typeof current> {
  if (!current) throw new BadRequest("no folder scanned yet");
  return current;
}

/** Progress reporter that also aborts the running pass once the user pressed Cancel. */
function cancellable(label: string): (done: number, total: number) => void {
  const gen = cancelGen;
  const report = progress(label);
  return (done, total) => {
    if (gen !== cancelGen) throw new Cancelled();
    report(done, total);
  };
}

/** Group the current scan by an async key, one file at a time, with progress + cancel. */
async function groupEach(label: string, keyOf: (f: FileInfo) => Promise<string>): Promise<Record<string, string[]>> {
  const { files } = scanned();
  const report = cancellable(label);
  const out: Record<string, string[]> = {};
  for (let i = 0; i < files.length; i++) {
    const key = await keyOf(files[i]).catch(() => "Unreadable");
    (out[key] ??= []).push(files[i].path);
    report(i + 1, files.length);
  }
  return out;
}

const paths = (groups: Record<string, FileInfo[]>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(groups).map(([k, fs]) => [k, fs.map((f) => f.path)]));

/** A history log path from the renderer: must be a run log under our history folder. */
function historyPath(v: unknown): string {
  const p = absPath(v, "history file");
  if (!isInside(p, historyRoot()) || !p.endsWith(".txt")) throw new BadRequest("not a history file");
  return p;
}

/** A plan from the renderer: [{ dest, paths }]. Files must come from the current scan;
 *  destinations must be inside the source folder, or under the fixed part of an
 *  enabled rule's absolute destination ("/mnt/usb/{year}" → /mnt/usb). */
async function checkPlan(srcDir: string, plan: unknown): Promise<{ dest: string; files: FileInfo[] }[]> {
  if (!Array.isArray(plan)) throw new BadRequest("plan: array expected");
  const roots = (await loadRules()).rules
    .filter((r) => r.on && isAbsoluteDest(r.dest))
    .map((r) => staticPrefix(r.dest))
    .filter((p) => p && path.isAbsolute(p));
  return plan.map((g) => {
    const o = (g ?? {}) as Record<string, unknown>;
    const dest = absPath(o.dest, "destination");
    if (!isInside(dest, srcDir) && !roots.some((r) => isInside(dest, r))) {
      throw new BadRequest(`destination outside the folder and not set by a rule: ${dest}`);
    }
    if (!Array.isArray(o.paths)) throw new BadRequest("plan: paths expected");
    const files = o.paths.map((p) => {
      const f = isStr(p) ? scanned().byPath.get(p) : undefined;
      if (!f) throw new BadRequest(`not a file from the current scan: ${String(p)}`);
      return f;
    });
    return { dest, files };
  });
}

/** ipcMain.handle, but only for our own window's page. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- handlers validate their own arguments
function handle(channel: string, fn: (e: IpcMainInvokeEvent, ...args: any[]) => unknown): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!main_window || e.sender !== main_window.webContents || !e.senderFrame?.url.startsWith("file://")) {
      throw new Error("IPC from an unexpected sender");
    }
    return fn(e, ...args);
  });
}

let autoHistoryFile = "";

/** Realtime progress for the renderer: which pass is running and how far it got. */
function progress(label: string): (done: number, total: number) => void {
  return (done, total) => {
    if (main_window && !main_window.isDestroyed()) {
      main_window.webContents.send("progress", { label, done, total });
    }
  };
}

async function registerIpc(): Promise<void> {
  handle("settings:get", () => getSettings());
  handle("settings:set", (_e, s: unknown) => setSettings(normalizeSettings(s)));

  handle("dirs:pick", async () => {
    const r = await dialog.showOpenDialog(main_window!, { properties: ["openDirectory"] });
    return r.canceled ? null : r.filePaths[0];
  });

  handle("dirs:quick", () => ({
    home: app.getPath("home"),
    desktop: app.getPath("desktop"),
    documents: app.getPath("documents"),
    downloads: app.getPath("downloads"),
    pictures: app.getPath("pictures"),
    music: app.getPath("music"),
    videos: app.getPath("videos"),
  }));

  // The last scan lives here: grouping calls and organize plans refer to its files by
  // path, so big folders don't cross IPC on every regroup and a plan can only name
  // files that scan really found.
  handle("scan", async (_e, dir: unknown, recursive: unknown) => {
    const root = absPath(dir, "folder");
    const report = progress("Scanning");
    const res = await scanDir(root, recursive === true, (found) => report(found, 0)); // total unknown while walking
    current = { dir: root, files: res.files, byPath: new Map(res.files.map((f) => [f.path, f])) };
    return res;
  });

  handle("op:cancel", () => {
    cancelGen++;
  });

  handle("group", (_e, mode: "type" | "ext" | "size" | "date") =>
    paths(Object.fromEntries(groupFiles(scanned().files, mode)))
  );

  handle("rules:get", () => loadRules());
  handle("rules:set", (_e, cfg: unknown) => saveRules(normalizeRules(cfg)));

  // rules:match — content rules read cached extracted text (same cache as content:group)
  handle("rules:match", async (_e, cfg: unknown) => {
    const res = await matchRules(scanned().files, normalizeRules(cfg), ruleCtx(), cancellable("Checking rules"));
    return { matched: Object.fromEntries(res.matched), unmatched: res.unmatched.map((f) => f.path) };
  });

  handle("content:group", () => groupEach("Reading content", contentGroup));
  handle("exif:photoGroup", (_e, mode: string) =>
    groupEach("Reading photo dates", (f) => photoGroup(appRoot, f, mode as "year" | "month" | "date" | "country" | "city")));
  handle("exif:audioGroup", (_e, mode: string) =>
    groupEach("Reading audio tags", (f) => audioGroup(appRoot, f, mode as "artist" | "album" | "artist-album")));
  handle("tags:group", () => groupEach("Reading tags", tagsGroup));

  handle("ebook:group", async (_e, mode: string) => {
    const s = await getSettings();
    return paths(await groupEbooks(scanned().files, mode as BookMode, catalog, s.googleBooksKey, cancellable("Reading book details"), s.onlineLookup));
  });

  handle("organize:preview", async (_e, rawPlan: unknown) => {
    const { dir } = scanned();
    const s = await getSettings();
    return previewPlan(await checkPlan(dir, rawPlan), { move: s.move, sameName: s.sameName, sanitizeNames: s.sanitizeNames });
  });

  handle("organize", async (_e, rawPlan: unknown) => {
    const { dir } = scanned();
    const plan = await checkPlan(dir, rawPlan);
    const s = await getSettings();
    const gen = cancelGen;
    const result = await ensureAutoOrganizer().pause(() => organize(dir, plan, {
      move: s.move,
      sameName: s.sameName,
      historyDir: historyRoot(),
      removeEmptyDirs: s.removeEmptyDirs,
      sanitizeNames: s.sanitizeNames,
      onProgress: progress("Organizing"),
      shouldStop: () => gen !== cancelGen,
    }));
    await telemetry.record("organize-run");
    await telemetry.record(result.failed.length ? "organize-failed" : "organize-ok");
    return result;
  });

  handle("history:list", (_e, dir: unknown) => listHistory(historyRoot(), absPath(dir, "folder")));
  handle("history:read", async (_e, file: unknown) => {
    const h = await readHistoryFile(historyPath(file));
    return { ...h, undone: [...h.undone] }; // plain JSON for the renderer (it reads undone.length)
  });
  handle("history:undo", async (_e, file: unknown) => {
    const log = historyPath(file);
    const res = await ensureAutoOrganizer().pause(() => undoHistoryFile(log, progress("Undoing")));
    await telemetry.record("undo-run");
    await telemetry.record(res.failed.length ? "undo-failed" : "undo-ok");
    return res;
  });
  handle("history:delete", (_e, file: unknown) => deleteHistoryFile(historyPath(file)));
  handle("history:clear", (_e, dir: unknown) => clearHistory(historyRoot(), absPath(dir, "folder")));
  handle("history:open", async (_e, file: unknown) => {
    const err = await shell.openPath(historyPath(file)); // FR-9.3: view the log in the default editor
    if (err) throw new Error(err);
  });

  handle("auto:get", async () => {
    const ao = ensureAutoOrganizer();
    const rules = await ao.load();
    // photo/video metadata is parsed natively, so EXIF is always readable
    return { rules, running: rules.filter((r) => ao.isRunning(r.id)).map((r) => r.id), exifAvailable: true };
  });

  handle("auto:set", async (_e, raw: unknown) => {
    if (!Array.isArray(raw)) throw new BadRequest("auto rules: array expected");
    const rules: AutoRule[] = raw.map((r: Record<string, unknown>, i) => ({
      id: isStr(r?.id) && r.id ? r.id : `a${Date.now()}-${i}`,
      src: isStr(r?.src) ? r.src.trim() : "",
      dest: isStr(r?.dest) ? r.dest.trim() : "",
      on: r?.on === true,
      rules: normalizeRules({ version: 1, combine: "or", dirsFromRules: false, rules: r?.rules }).rules,
    }));
    const ao = ensureAutoOrganizer();
    await ao.save(rules);
    await ao.stopAll();
    const errors = await startAutoRules(rules);
    return { errors, running: rules.filter((r) => ao.isRunning(r.id)).map((r) => r.id) };
  });

  handle("telemetry:set", async (_e, on: unknown) => {
    const s = await getSettings();
    await setSettings({ ...s, telemetry: on === true });
  });

  // the renderer agreed to close (second step of the close handshake, FR-10.3)
  handle("app:safe-close", () => {
    forceClose = true;
    main_window?.close();
  });
}

function createWindow(): void {
  forceClose = false;
  main_window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 940,
    minHeight: 600,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true, // SEC-1
      nodeIntegration: false, // SEC-1
      sandbox: true, // SEC-1
      webviewTag: false, // SEC-1
    },
  });
  main_window.setMenuBarVisibility(false);
  main_window.loadFile(path.join(__dirname, "index.html"));

  main_window.on("close", (e) => {
    if (!forceClose) {
      e.preventDefault();
      main_window?.webContents.send("app-close"); // safe two-step close (FR-10.3)
    }
  });
}

function createTray(): void {
  try {
    tray = new Tray(nativeImage.createEmpty());
    tray.setToolTip("File Organizer");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: "Open", click: () => main_window?.show() },
        { label: "Quit", click: () => app.quit() },
      ])
    );
    tray.on("click", () => main_window?.show());
  } catch {
    tray = null; // tray unsupported on this platform → non-fatal
  }
}

async function start(): Promise<void> {
  await fs.mkdir(historyRoot(), { recursive: true });
  cachedSettings = await settingsStore.load();
  applyAutostart(cachedSettings);
  autoHistoryFile = path.join(historyRoot(), "auto", "auto-organize.txt");
  await fs.mkdir(path.dirname(autoHistoryFile), { recursive: true });
  await telemetry.record("app-start");

  app.on("second-instance", () => {
    if (main_window) {
      main_window.show();
      main_window.focus();
    }
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  // an explicit Quit (tray, Cmd+Q) must not wait for the window's close handshake
  app.on("before-quit", () => {
    forceClose = true;
  });
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });

  await registerIpc();
  app.whenReady().then(() => {
    createWindow();
    createTray();
    void ensureAutoOrganizer().load().then(startAutoRules).catch(() => undefined);
  });
}

void start();
