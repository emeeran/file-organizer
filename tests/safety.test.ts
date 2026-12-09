// Regression tests for the 2026-12-09 review fixes (TASKS.md M6, data safety).
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { organize, historyDirFor, legacyHistoryDirFor } from "../src/main/organize";
import { clearHistory, listHistory, undoHistoryFile } from "../src/main/history";
import { expandTemplate, isAbsoluteDest, matchRules, normalizeRules, staticPrefix, DEFAULT_RULES, type Rule } from "../src/main/rules";
import { sanitizeSegment } from "../src/main/paths";
import { metaSegment } from "../src/main/exif";
import { normalizeSettings } from "../src/main/settings";
import { AutoOrganizer, isInside, isTempName } from "../src/main/auto";
import type { FileInfo } from "../src/main/types";

let tmp: string;
let historyDir: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-safety-"));
  historyDir = path.join(tmp, "history");
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function fi(p: string, extra: Partial<FileInfo> = {}): FileInfo {
  return {
    path: p, dir: path.dirname(p), name: path.basename(p, path.extname(p)), ext: path.extname(p).slice(1),
    type: "other", size: 1, mtime: 0, ctime: 0, atime: 0, isDir: false, ...extra,
  };
}

async function file(p: string, content = "x"): Promise<string> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  await fs.writeFile(p, content);
  return p;
}

const read = (p: string) => fs.readFile(p, "utf8");

describe("organize never destroys data", () => {
  it("leaves a file that is already in its destination alone (copy + overwrite included)", async () => {
    const src = path.join(tmp, "src");
    const photo = await file(path.join(src, "photo", "x.jpg"), "precious");
    for (const move of [true, false]) {
      const res = await organize(src, [{ dest: path.join(src, "photo"), files: [fi(photo)] }],
        { move, sameName: "overwrite", historyDir });
      expect(res.unchanged).toBe(1);
      expect(await read(photo)).toBe("precious");
    }
    const res = await organize(src, [{ dest: path.join(src, "photo"), files: [fi(photo)] }],
      { move: true, sameName: "suffix", historyDir });
    expect(res.unchanged).toBe(1);
    expect(await fs.readdir(path.join(src, "photo"))).toEqual(["x.jpg"]); // no "x (1).jpg"
  });

  it("keeps the file an overwrite replaced, and undo puts it back", async () => {
    const src = path.join(tmp, "src"), out = path.join(tmp, "out");
    const incoming = await file(path.join(src, "a.txt"), "new");
    await file(path.join(out, "a.txt"), "old");
    const res = await organize(src, [{ dest: out, files: [fi(incoming)] }], { move: true, sameName: "overwrite", historyDir });
    expect(res.organized).toBe(1);
    expect(await read(path.join(out, "a.txt"))).toBe("new");

    const undo = await undoHistoryFile(res.historyFile);
    expect(undo.failed).toEqual([]);
    expect(await read(path.join(out, "a.txt"))).toBe("old");
    expect(await read(incoming)).toBe("new");
  });

  it("undo never overwrites a file that now sits at the original path", async () => {
    const src = path.join(tmp, "src"), out = path.join(tmp, "out");
    const report = await file(path.join(src, "report.pdf"), "v1");
    const res = await organize(src, [{ dest: out, files: [fi(report)] }], { move: true, sameName: "suffix", historyDir });
    await file(report, "v2 downloaded again");
    const undo = await undoHistoryFile(res.historyFile);
    expect(await read(report)).toBe("v2 downloaded again");
    expect(undo.restoredAs).toEqual([{ path: report, as: path.join(src, "report (1).pdf") }]);
    expect(await read(path.join(src, "report (1).pdf"))).toBe("v1");
  });

  it("undo leaves a destination folder that existed before the run", async () => {
    const src = path.join(tmp, "src"), out = path.join(tmp, "Existing");
    await fs.mkdir(out);
    const a = await file(path.join(src, "a.txt"));
    const res = await organize(src, [{ dest: out, files: [fi(a)] }], { move: true, sameName: "suffix", historyDir });
    await undoHistoryFile(res.historyFile);
    expect((await fs.stat(out)).isDirectory()).toBe(true);
  });

  it("copies keep the source's modification time", async () => {
    const src = path.join(tmp, "src"), out = path.join(tmp, "out");
    const a = await file(path.join(src, "a.txt"));
    const when = new Date("2015-06-01T12:00:00Z");
    await fs.utimes(a, when, when);
    await organize(src, [{ dest: out, files: [fi(a)] }], { move: false, sameName: "suffix", historyDir });
    expect((await fs.stat(path.join(out, "a.txt"))).mtime.getTime()).toBe(when.getTime());
    expect((await fs.readdir(out)).filter((n) => n.includes(".fo-"))).toEqual([]); // no temp leftovers
  });
});

describe("history is per folder", () => {
  it("keys history by the full path, not the folder name", async () => {
    const a = path.join(tmp, "a", "Photos"), b = path.join(tmp, "b", "Photos");
    expect(historyDirFor(a, historyDir)).not.toBe(historyDirFor(b, historyDir));
    await file(path.join(a, "1.txt"));
    await file(path.join(b, "2.txt"));
    await organize(a, [{ dest: path.join(a, "T"), files: [fi(path.join(a, "1.txt"))] }], { move: true, sameName: "suffix", historyDir });
    await organize(b, [{ dest: path.join(b, "T"), files: [fi(path.join(b, "2.txt"))] }], { move: true, sameName: "suffix", historyDir });
    expect(await listHistory(historyDir, a)).toHaveLength(1);
    await clearHistory(historyDir, a);
    expect(await listHistory(historyDir, a)).toHaveLength(0);
    expect(await listHistory(historyDir, b)).toHaveLength(1);
  });

  it("two runs in quick succession get separate logs", async () => {
    const src = path.join(tmp, "src");
    const runs = await Promise.all([1, 2, 3].map(async (i) => {
      const f = await file(path.join(src, `${i}.txt`));
      return organize(src, [{ dest: path.join(src, "T"), files: [fi(f)] }], { move: true, sameName: "suffix", historyDir });
    }));
    expect(new Set(runs.map((r) => r.historyFile)).size).toBe(3);
  });

  it("still lists old-layout logs, but only those for this folder", async () => {
    const mine = path.join(tmp, "x", "Downloads"), other = path.join(tmp, "y", "Downloads");
    const legacy = legacyHistoryDirFor(mine, historyDir);
    await file(path.join(legacy, "2025-01-01T00-00-00.txt"), `# organize - ${mine} - move\n`);
    await file(path.join(legacy, "2025-01-02T00-00-00.txt"), `# organize - ${other} - move\n`);
    expect((await listHistory(historyDir, mine)).map((f) => path.basename(f))).toEqual(["2025-01-01T00-00-00.txt"]);
  });
});

describe("destinations and names", () => {
  it("keeps absolute rule destinations absolute", () => {
    const f = fi("/in/a.jpg", { mtime: Date.UTC(2024, 2, 5) });
    expect(expandTemplate("/mnt/usb/Photos/{year}", f)).toBe("/mnt/usb/Photos/2024");
    expect(expandTemplate("C:/Photos/{year}", f)).toBe("C:/Photos/2024");
    expect(expandTemplate("C:\\Photos\\{year}", f)).toBe("C:/Photos/2024");
    expect(expandTemplate("Photos/{year}", f)).toBe("Photos/2024");
    expect(isAbsoluteDest("/x")).toBe(true);
    expect(isAbsoluteDest("x/y")).toBe(false);
    expect(staticPrefix("/mnt/usb/{year}/x")).toBe("/mnt/usb");
  });

  it("turns hostile metadata into one plain folder name", () => {
    for (const evil of ["../../.config/autostart", "/etc", "..", "C:\\Windows", "a/../../b"]) {
      const seg = metaSegment(evil, "Unknown");
      expect(seg).not.toMatch(/[\\/]/);
      expect(seg.startsWith(".")).toBe(false);
      expect(seg).not.toBe("");
    }
    expect(metaSegment("", "Unknown artist")).toBe("Unknown artist");
    expect(sanitizeSegment("CON")).toBe("CON_");
    expect(sanitizeSegment("😀".repeat(100))).toBe("😀".repeat(80));
  });
});

describe("rules", () => {
  const run = async (rule: Partial<Rule>, f: FileInfo, ctx = {}) =>
    (await matchRules([f], { ...DEFAULT_RULES, rules: [{ id: "r", field: "name", condition: "regex", value: "", dest: "D", on: true, ...rule }] }, ctx)).matched.has(f.path);

  it("uses regex values verbatim", async () => {
    expect(await run({ value: "^\\D+$" }, fi("/a/abc.txt"))).toBe(true);
    expect(await run({ value: "^a{1,2}$" }, fi("/a/aa.txt"))).toBe(true);
    expect(await run({ value: "^(foo|bar)$" }, fi("/a/bar.txt"))).toBe(true);
    expect(await run({ value: "^\\D+$" }, fi("/a/abc1.txt"))).toBe(false);
    expect(await run({ value: "([" }, fi("/a/x.txt"))).toBe(false); // invalid pattern never matches
  });

  it("does not treat an unreadable file as 'does not contain'", async () => {
    const ctx = { content: async () => null };
    expect(await run({ field: "content", condition: "not-contains", value: "secret" }, fi("/a/enc.pdf"), ctx)).toBe(false);
    expect(await run({ field: "content", condition: "contains", value: "secret" }, fi("/a/enc.pdf"), ctx)).toBe(false);
  });

  it("AND mode skips content extraction once a cheap rule failed", async () => {
    let reads = 0;
    const ctx = { content: async () => { reads++; return "x"; } };
    const cfg = normalizeRules({ combine: "and", rules: [
      { id: "c", field: "content", condition: "contains", value: "x", dest: "D", on: true },
      { id: "e", field: "ext", condition: "is", value: "pdf", dest: "", on: true },
    ] });
    await matchRules([fi("/a/b.txt")], cfg, ctx);
    expect(reads).toBe(0);
  });

  it("normalizes rules and settings from untrusted input", () => {
    const cfg = normalizeRules({ combine: "bogus", rules: [{ field: "nope" }, { field: "ext", value: 3 }, null] });
    expect(cfg.combine).toBe("or");
    expect(cfg.rules).toHaveLength(1);
    expect(cfg.rules[0].value).toBe("");
    const s = normalizeSettings({ telemetry: "false", sameName: "delete-all", previewLimit: 99999, onlineLookup: true });
    expect(s.telemetry).toBe(false);
    expect(s.sameName).toBe("suffix");
    expect(s.previewLimit).toBe(100);
    expect(s.onlineLookup).toBe(true);
  });
});

describe("auto-organize", () => {
  it("recognizes in-progress downloads and compares paths by component", () => {
    for (const n of ["a.pdf.crdownload", "a.part", "b.!qB", "c.aria2", "x.partial", "~$doc.docx", ".DS_Store"]) {
      expect(isTempName(n)).toBe(true);
    }
    expect(isTempName("report.pdf")).toBe(false);
    expect(isInside("/x/Sorted2/a", "/x/Sorted")).toBe(false);
    expect(isInside("/x/Sorted/a", "/x/Sorted")).toBe(true);
  });

  it("refuses rules that could never work instead of looking busy", () => {
    const base = { id: "a", on: true, rules: [{ id: "r", field: "ext" as const, condition: "is", value: "pdf", dest: "", on: true }] };
    expect(AutoOrganizer.problem({ ...base, src: "/in", dest: "" })).toMatch(/destination/);
    expect(AutoOrganizer.problem({ ...base, src: "/in", dest: "/out", rules: [] })).toMatch(/conditions/);
    expect(AutoOrganizer.problem({ ...base, src: "/out/in", dest: "/out" })).toMatch(/inside/);
    expect(AutoOrganizer.problem({ ...base, src: "/in", dest: "/out" })).toBeNull();
  });

  it("waits for a file to stop growing, then files it with its real type", async () => {
    const src = path.join(tmp, "in"), dest = path.join(tmp, "out");
    await fs.mkdir(src);
    const ao = new AutoOrganizer({
      appRoot: tmp, storeFile: path.join(tmp, "auto.json"), sameName: () => "suffix", move: () => true,
      ctx: () => ({}), settleMs: 150,
    });
    const events: unknown[] = [];
    ao.onChange = (e) => events.push(e);
    await ao.start({
      id: "a", src, dest, on: true,
      rules: [{ id: "r", field: "type", condition: "is", value: "pdf", dest: "", on: true }],
    }, path.join(tmp, "auto-log.txt"));
    try {
      const target = path.join(src, "doc.pdf");
      const fh = await fs.open(target, "w");
      await fh.write("part 1 ");
      await new Promise((r) => setTimeout(r, 60));
      await fh.write("part 2"); // still being written: must not move yet
      await fh.close();
      await fs.writeFile(path.join(src, "skip.pdf.crdownload"), "partial");
      for (let i = 0; i < 60 && !(await fs.stat(path.join(dest, "doc.pdf")).catch(() => null)); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      await ao.idle();
      expect(await read(path.join(dest, "doc.pdf"))).toBe("part 1 part 2");
      expect(await fs.readdir(dest)).toEqual(["doc.pdf"]);
      expect(await fs.readdir(src)).toEqual(["skip.pdf.crdownload"]);
    } finally {
      await ao.stopAll();
    }
  });
});

describe("moves out of a folder the app may not write to", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("fails cleanly, leaving no extra copy behind", async () => {
    const src = path.join(tmp, "ro"), out = path.join(tmp, "out");
    const a = await file(path.join(src, "a.txt"), "keep");
    await fs.chmod(src, 0o555); // can read and link from it, can't unlink from it
    try {
      const res = await organize(src, [{ dest: out, files: [fi(a)] }], { move: true, sameName: "suffix", historyDir });
      expect(res.failed).toHaveLength(1);
      expect(await read(a)).toBe("keep");
      expect(await fs.readdir(out).catch(() => [])).toEqual([]);
    } finally {
      await fs.chmod(src, 0o755);
    }
  });
});
