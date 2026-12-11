import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS, type AppSettings } from "./types";

/** Settings from disk or the renderer, type-checked field by field: a wrong-typed value
 *  (e.g. "telemetry": "false") falls back to its default instead of being truthy. */
export function normalizeSettings(raw: unknown): AppSettings {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: AppSettings = { ...DEFAULT_SETTINGS };
  const pick = <K extends keyof AppSettings>(k: K, ok: (v: unknown) => boolean) => {
    if (ok(o[k])) out[k] = o[k] as AppSettings[K];
  };
  const bool = (v: unknown) => typeof v === "boolean";
  for (const k of ["move", "recursive", "multiLevel", "autostart", "telemetry", "onlineLookup", "removeEmptyDirs", "sanitizeNames"] as const) pick(k, bool);
  pick("sameName", (v) => v === "suffix" || v === "keep" || v === "overwrite");
  pick("theme", (v) => v === "light" || v === "dark" || v === "system");
  pick("previewLimit", (v) => Number.isInteger(v) && (v as number) >= 10 && (v as number) <= 5000);
  pick("googleBooksKey", (v) => typeof v === "string" && v.length < 200);
  return out;
}

export class SettingsStore {
  constructor(private file: string) {}

  async load(): Promise<AppSettings> {
    try {
      // merge over defaults, type-checked; unknown keys dropped (schema migration)
      return normalizeSettings(JSON.parse(await fs.readFile(this.file, "utf8")));
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async save(s: AppSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    // temp + rename: a crash mid-write never leaves a truncated settings file;
    // 0600 because it can hold an API key
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(normalizeSettings(s), null, 2), { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, this.file);
  }
}
