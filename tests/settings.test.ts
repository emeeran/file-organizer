import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsStore } from "../src/main/settings";
import { DEFAULT_SETTINGS, type AppSettings } from "../src/main/types";

let tmp: string;
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("settings store", () => {
  it("returns defaults when no file exists", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-set-"));
    const store = new SettingsStore(path.join(tmp, "settings.json"));
    expect(await store.load()).toEqual(DEFAULT_SETTINGS);
  });

  it("persists and merges over defaults", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-set-"));
    const file = path.join(tmp, "settings.json");
    const store = new SettingsStore(file);
    const partial = { move: false, theme: "dark" } as Partial<AppSettings>;
    await store.save({ ...DEFAULT_SETTINGS, ...partial });
    const loaded = await store.load();
    expect(loaded.move).toBe(false);
    expect(loaded.theme).toBe("dark");
    expect(loaded.telemetry).toBe(DEFAULT_SETTINGS.telemetry); // untouched default
  });

  it("drops unknown keys from newer/older schemas", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-set-"));
    const file = path.join(tmp, "settings.json");
    await fs.writeFile(file, JSON.stringify({ ...DEFAULT_SETTINGS, hacked: true, freeFiles: "NaN" }));
    const loaded = await new SettingsStore(file).load();
    expect("hacked" in loaded).toBe(false);
  });
});
