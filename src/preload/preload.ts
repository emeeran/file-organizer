import { contextBridge, ipcRenderer, webUtils } from "electron";

// Sandboxed preload: the ONLY renderer→main channel (PRD SEC-1).
// Typed API surface, no raw ipcRenderer exposure.

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args);

const api = {
  getSettings: () => invoke("settings:get"),
  setSettings: (s: unknown) => invoke("settings:set", s),

  pickFolder: () => invoke("dirs:pick"),
  quickDirs: () => invoke("dirs:quick"),
  pathForFile: (file: File) => webUtils.getPathForFile(file),

  scan: (dir: string, recursive: boolean) => invoke("scan", dir, recursive),
  group: (mode: string, files: unknown[]) => invoke("group", mode, files),

  getRules: () => invoke("rules:get"),
  setRules: (cfg: unknown) => invoke("rules:set", cfg),
  matchRules: (files: unknown[], cfg: unknown) => invoke("rules:match", files, cfg),

  contentContains: (f: unknown, needle: string) => invoke("content:contains", f, needle),
  contentGroup: (files: unknown[]) => invoke("content:group", files),

  photoGroup: (mode: string, files: unknown[]) => invoke("exif:photoGroup", mode, files),
  audioGroup: (mode: string, files: unknown[]) => invoke("exif:audioGroup", mode, files),
  tagsGroup: (files: unknown[]) => invoke("tags:group", files),
  ebookGroup: (mode: string, files: unknown[]) => invoke("ebook:group", mode, files),

  organize: (srcDir: string, plan: unknown[]) => invoke("organize", srcDir, plan),

  historyList: (dirName: string) => invoke("history:list", dirName),
  historyRead: (file: string) => invoke("history:read", file),
  historyUndo: (file: string) => invoke("history:undo", file),
  historyDelete: (file: string) => invoke("history:delete", file),
  historyClear: (dirName: string) => invoke("history:clear", dirName),

  autoGet: () => invoke("auto:get"),
  autoSet: (rules: unknown[]) => invoke("auto:set", rules),

  telemetrySet: (on: boolean) => invoke("telemetry:set", on),

  onClose: (cb: () => void) => {
    ipcRenderer.on("app-close", () => cb());
  },
  onProgress: (cb: (p: { label: string; done: number; total: number }) => void) => {
    ipcRenderer.on("progress", (_e, p) => cb(p));
  },
  confirmClose: () => invoke("app:safe-close"),
};

contextBridge.exposeInMainWorld("organizer", api);

export type OrganizerApi = typeof api;
