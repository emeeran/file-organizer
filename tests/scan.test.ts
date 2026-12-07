import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { groupFiles, scanDir } from "../src/main/scan";

let tmp: string;
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("scanDir", () => {
  it("scans recursive and non-recursive", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-scan-"));
    await fs.writeFile(path.join(tmp, "a.txt"), "x");
    await fs.mkdir(path.join(tmp, "sub"));
    await fs.writeFile(path.join(tmp, "sub", "b.jpg"), "y");

    const flat = await scanDir(tmp, false);
    expect(flat.files.map((f) => f.name)).toEqual(["a"]);
    expect(flat.dirs.map((d) => d.name)).toEqual(["sub"]);

    const deep = await scanDir(tmp, true);
    expect(deep.files.map((f) => f.name).sort()).toEqual(["a", "b"]);
  });

  it("maps types from extensions", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-scan-"));
    await fs.writeFile(path.join(tmp, "photo.jpg"), "x");
    await fs.writeFile(path.join(tmp, "doc.pdf"), "y");
    await fs.writeFile(path.join(tmp, "noext"), "z");
    const res = await scanDir(tmp, false);
    const byName = Object.fromEntries(res.files.map((f) => [f.name, f.type]));
    expect(byName["photo"]).toBe("photo");
    expect(byName["doc"]).toBe("pdf");
    expect(byName["noext"]).toBe("other");
  });

  it("skips symlinks (loop safety)", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-scan-"));
    await fs.writeFile(path.join(tmp, "real.txt"), "x");
    await fs.symlink(path.join(tmp, "real.txt"), path.join(tmp, "link.txt"));
    await fs.symlink(tmp, path.join(tmp, "loop")); // cyclic link
    const res = await scanDir(tmp, true);
    expect(res.files.map((f) => f.name)).toEqual(["real"]);
    expect(res.errors).toHaveLength(0);
  });

  it("reports unreadable dirs as errors, not crashes", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-scan-"));
    await fs.writeFile(path.join(tmp, "x.txt"), "x");
    // scanning a path that is a file → readdir fails → reported as error
    const res = await scanDir(path.join(tmp, "x.txt"), false);
    expect(res.files).toHaveLength(0);
    expect(res.errors.length).toBeGreaterThan(0);
  });
});

describe("groupFiles", () => {
  it("groups by size and date buckets", () => {
    const now = Date.UTC(2026, 5, 15);
    const mk = (name: string, size: number, mtime: number) => ({
      path: "/x/" + name, dir: "/x", name, ext: "txt", type: "text",
      size, mtime, ctime: mtime, atime: mtime, isDir: false,
    });
    const files = [
      mk("tiny", 10, now - 86400_000),
      mk("huge", 2 * 1024 ** 3, Date.UTC(2024, 0, 1)),
    ];
    const sizes = groupFiles(files, "size");
    expect([...sizes.keys()]).toContain("Tiny (< 1 KB)");
    expect([...sizes.keys()]).toContain("Massive (> 1 GB)");
    const dates = groupFiles(files, "date");
    expect([...dates.keys()].sort()).toEqual(["2024-01", "2026-06"]);
  });
});
