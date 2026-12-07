import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS, type AppSettings } from "./types";

export class SettingsStore {
  constructor(private file: string) {}

  async load(): Promise<AppSettings> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, "utf8"));
      // merge over defaults; drop unknown keys (schema migration)
      const out = { ...DEFAULT_SETTINGS };
      for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof AppSettings)[]) {
        if (k in raw) (out as Record<string, unknown>)[k] = raw[k];
      }
      return out;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async save(s: AppSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(s, null, 2), "utf8");
  }
}
