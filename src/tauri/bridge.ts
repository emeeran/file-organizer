import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";

// Tauri bridge: exposes the same window.organizer surface the renderer was
// written against, so renderer.ts stays shared with the Electron build.

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (e) {
    throw new Error(typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
  }
}

async function groups(command: string, args: Record<string, unknown>): Promise<Record<string, unknown[]>> {
  return Object.fromEntries(await call<[string, unknown[]][]>(command, args));
}

const api = {
  getSettings: () => call("settings_get"),
  setSettings: (s: unknown) => call("settings_set", { settings: s }),

  pickFolder: () => call<string | null>("dirs_pick"),
  quickDirs: () => call<[string, string][]>("dirs_quick").then(Object.fromEntries),
  pathForFile: (_file: File) => "", // file paths come from onDrop below

  scan: (dir: string, recursive: boolean) => call("scan", { dir, recursive }),
  group: (mode: string, files: unknown[]) => groups("group", { mode, files }),

  getRules: () => call("rules_get"),
  setRules: (cfg: unknown) => call("rules_set", { cfg }),
  matchRules: async (files: unknown[], cfg: unknown) => {
    const res = await call<{ matched: [string, unknown][]; unmatched: unknown[] }>("rules_match", { files, cfg });
    return { ...res, matched: Object.fromEntries(res.matched) };
  },

  contentContains: (f: unknown, needle: string) => call("content_contains", { f, needle }),
  contentGroup: (files: unknown[]) => groups("content_group", { files }),

  photoGroup: (mode: string, files: unknown[]) => groups("exif_photo_group", { mode, files }),
  audioGroup: (mode: string, files: unknown[]) => groups("exif_audio_group", { mode, files }),
  tagsGroup: (files: unknown[]) => groups("tags_group", { files }),
  ebookGroup: (mode: string, files: unknown[]) => groups("ebook_group", { mode, files }),

  organize: (srcDir: string, plan: unknown[]) => call("organize", { srcDir, plan }),

  historyList: (dirName: string) => call("history_list", { dirName }),
  historyRead: (file: string) => call("history_read", { file }),
  historyUndo: (file: string) => call("history_undo", { file }),
  historyDelete: (file: string) => call("history_delete", { file }),
  historyClear: (dirName: string) => call("history_clear", { dirName }),

  autoGet: () => call("auto_get"),
  autoSet: (rules: unknown[]) => call("auto_set", { rules }),

  telemetrySet: (on: boolean) => call("telemetry_set", { on }),

  onClose: (cb: () => void) => {
    void listen("app-close", () => cb());
  },
  onProgress: (cb: (p: { label: string; done: number; total: number }) => void) => {
    void listen<{ label: string; done: number; total: number }>("progress", (e) => cb(e.payload));
  },
  onDrop: (cb: (path: string) => void) => {
    void getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "drop" && event.payload.paths.length > 0) {
        cb(event.payload.paths[0]);
      }
    });
  },
  confirmClose: () => call("app_safe_close"),
};

(window as unknown as { organizer: typeof api }).organizer = api;
