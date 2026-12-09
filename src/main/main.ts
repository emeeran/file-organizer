import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage } from "electron";
import path from "node:path";
import fsSync from "node:fs";
import { promises as fs } from "node:fs";
import { scanDir, groupFiles } from "./scan";
import { organize } from "./organize";
import { listHistory, readHistoryFile, undoHistoryFile, deleteHistoryFile, clearHistory } from "./history";
import { matchRules, type RulesConfig, type RuleCtx } from "./rules";
import { SettingsStore } from "./settings";
import { contentContains, contentGroup, contentText } from "./extract";
import { readExif, photoGroup, audioGroup } from "./exif";
import { readTags } from "./tags";
import { groupEbooks, type BookMode } from "./ebook";
import { Catalog } from "./catalog";
import { AutoOrganizer, type AutoRule } from "./auto";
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
  cachedSettings = s;
  await settingsStore.save(s);
  applyAutostart(s);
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
    return JSON.parse(await fs.readFile(path.join(userDataPath(), "rules.json"), "utf8")) as RulesConfig;
  } catch {
    return { version: 1, combine: "or", dirsFromRules: false, rules: [] };
  }
}

async function saveRules(cfg: RulesConfig): Promise<void> {
  await fs.mkdir(userDataPath(), { recursive: true });
  await fs.writeFile(path.join(userDataPath(), "rules.json"), JSON.stringify(cfg, null, 2), "utf8");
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
      ctx: autoCtx,
    });
  }
  return autoOrganizer;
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
  ipcMain.handle("settings:get", () => getSettings());
  ipcMain.handle("settings:set", (_e, s: AppSettings) => setSettings(s));

  ipcMain.handle("dirs:pick", async () => {
    const r = await dialog.showOpenDialog(main_window!, { properties: ["openDirectory"] });
    return r.canceled ? null : r.filePaths[0];
  });

  ipcMain.handle("dirs:quick", () => ({
    home: app.getPath("home"),
    desktop: app.getPath("desktop"),
    documents: app.getPath("documents"),
    downloads: app.getPath("downloads"),
    pictures: app.getPath("pictures"),
    music: app.getPath("music"),
    videos: app.getPath("videos"),
  }));

  ipcMain.handle("scan", (_e, dir: string, recursive: boolean) => {
    const report = progress("Scanning");
    return scanDir(dir, recursive, (found) => report(found, 0)); // the total is unknown while walking
  });

  ipcMain.handle("group", (_e, mode: "type" | "ext" | "size" | "date", files: FileInfo[]) =>
    Object.fromEntries(groupFiles(files, mode))
  );

  ipcMain.handle("rules:get", () => loadRules());
  ipcMain.handle("rules:set", (_e, cfg: RulesConfig) => saveRules(cfg));

  // rules:match — content rules read cached extracted text (same cache as content:group)
  ipcMain.handle("rules:match", (_e, files: FileInfo[], cfg: RulesConfig) =>
    matchRules(files, cfg, ruleCtx(), progress("Checking rules"))
  );

  ipcMain.handle("content:contains", (_e, f: FileInfo, needle: string) => contentContains(f, needle));
  ipcMain.handle("content:group", async (_e, files: FileInfo[]) => {
    const out: Record<string, FileInfo[]> = {};
    const report = progress("Reading content");
    for (let i = 0; i < files.length; i++) {
      const key = await contentGroup(files[i]);
      (out[key] ??= []).push(files[i]);
      report(i + 1, files.length);
    }
    return out;
  });

  ipcMain.handle("exif:photoGroup", async (_e, mode: string, files: FileInfo[]) => {
    const out: Record<string, FileInfo[]> = {};
    const report = progress("Reading photo dates");
    for (let i = 0; i < files.length; i++) {
      const key = await photoGroup(appRoot, files[i], mode as "year" | "month" | "date" | "country" | "city");
      (out[key] ??= []).push(files[i]);
      report(i + 1, files.length);
    }
    return out;
  });

  ipcMain.handle("exif:audioGroup", async (_e, mode: string, files: FileInfo[]) => {
    const out: Record<string, FileInfo[]> = {};
    const report = progress("Reading audio tags");
    for (let i = 0; i < files.length; i++) {
      const key = await audioGroup(appRoot, files[i], mode as "artist" | "album" | "artist-album");
      (out[key] ??= []).push(files[i]);
      report(i + 1, files.length);
    }
    return out;
  });

  ipcMain.handle("tags:group", async (_e, files: FileInfo[]) => {
    const out: Record<string, FileInfo[]> = {};
    const report = progress("Reading tags");
    for (let i = 0; i < files.length; i++) {
      const tags = await readTags(files[i]);
      const key = tags.length ? tags.join(", ") : "No tags";
      (out[key] ??= []).push(files[i]);
      report(i + 1, files.length);
    }
    return out;
  });

  ipcMain.handle("organize", async (_e, srcDir: string, plan: { dest: string; files: FileInfo[] }[]) => {
    const s = await getSettings();
    const result = await organize(srcDir, plan, {
      move: s.move,
      sameName: s.sameName,
      historyDir: historyRoot(),
      onProgress: progress("Organizing"),
    });
    await telemetry.record("organize-run");
    await telemetry.record(result.failed.length ? "organize-failed" : "organize-ok");
    return result;
  });

  ipcMain.handle("ebook:group", async (_e, mode: string, files: FileInfo[]) =>
    groupEbooks(files, mode as BookMode, catalog, (await getSettings()).googleBooksKey, progress("Reading book details"))
  );

  ipcMain.handle("history:list", (_e, dirName: string) => listHistory(historyRoot(), dirName));
  ipcMain.handle("history:read", async (_e, file: string) => {
    const h = await readHistoryFile(file);
    return { ...h, undone: [...h.undone] }; // plain JSON for the renderer (it reads undone.length)
  });
  ipcMain.handle("history:undo", async (_e, file: string) => {
    const res = await undoHistoryFile(file, progress("Undoing"));
    await telemetry.record("undo-run");
    await telemetry.record("undo-ok");
    return res;
  });
  ipcMain.handle("history:delete", (_e, file: string) => deleteHistoryFile(file));
  ipcMain.handle("history:clear", (_e, dirName: string) => clearHistory(historyRoot(), dirName));

  ipcMain.handle("auto:get", async () => {
    const ao = ensureAutoOrganizer();
    // photo/video metadata is parsed natively, so EXIF is always readable
    return { rules: await ao.load(), exifAvailable: true };
  });

  ipcMain.handle("auto:set", async (_e, rules: AutoRule[]) => {
    const ao = ensureAutoOrganizer();
    await ao.save(rules);
    await ao.stopAll();
    for (const rule of rules.filter((r) => r.on)) {
      await ao.start(rule, autoHistoryFile);
      await telemetry.record("auto-started");
    }
    return true;
  });

  ipcMain.handle("telemetry:set", async (_e, on: boolean) => {
    const s = await getSettings();
    await setSettings({ ...s, telemetry: on });
  });

  // the renderer agreed to close (second step of the close handshake, FR-10.3)
  ipcMain.handle("app:safe-close", () => {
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
    void (async () => {
      const rules = await ensureAutoOrganizer().load();
      for (const rule of rules.filter((r) => r.on)) {
        await ensureAutoOrganizer().start(rule, autoHistoryFile);
      }
    })();
  });
}

void start();
