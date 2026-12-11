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

  // grouping works on the folder scanned last (main keeps it); results are file paths
  scan: (dir: string, recursive: boolean) => invoke("scan", dir, recursive),
  group: (mode: string) => invoke("group", mode),
  cancel: () => invoke("op:cancel"),

  getRules: () => invoke("rules:get"),
  setRules: (cfg: unknown) => invoke("rules:set", cfg),
  matchRules: (cfg: unknown) => invoke("rules:match", cfg),

  contentGroup: () => invoke("content:group"),
  photoGroup: (mode: string) => invoke("exif:photoGroup", mode),
  audioGroup: (mode: string) => invoke("exif:audioGroup", mode),
  tagsGroup: () => invoke("tags:group"),
  ebookGroup: (mode: string) => invoke("ebook:group", mode),

  previewOrganize: (plan: unknown[]) => invoke("organize:preview", plan),
  organize: (plan: unknown[]) => invoke("organize", plan),

  historyList: (dir: string) => invoke("history:list", dir),
  historyRead: (file: string) => invoke("history:read", file),
  historyUndo: (file: string) => invoke("history:undo", file),
  historyDelete: (file: string) => invoke("history:delete", file),
  historyClear: (dir: string) => invoke("history:clear", dir),
  historyOpen: (file: string) => invoke("history:open", file),

  autoGet: () => invoke("auto:get"),
  autoSet: (rules: unknown[]) => invoke("auto:set", rules),

  telemetrySet: (on: boolean) => invoke("telemetry:set", on),

  onAutoEvent: (cb: (e: { type: string; ruleId?: string; file?: string; error?: string }) => void) => {
    ipcRenderer.on("auto-event", (_e, ev) => cb(ev));
  },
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
