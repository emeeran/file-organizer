import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { organize, OP, resolveCollision } from "../src/main/organize";
import type { FileInfo } from "../src/main/types";

let tmp: string;
let historyDir: string;

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

async function setup(): Promise<void> {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-org-"));
  historyDir = path.join(tmp, "history");
  await fs.mkdir(historyDir, { recursive: true });
}

function fi(dir: string, name: string): FileInfo {
  const ext = path.extname(name).slice(1);
  return {
    path: path.join(dir, name), dir, name: path.basename(name, path.extname(name)),
    ext, type: "other", size: 1, mtime: 0, ctime: 0, atime: 0, isDir: false,
  };
}

describe("organize", () => {
  it("moves files and logs them", async () => {
    await setup();
    const src = path.join(tmp, "src");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "x");
    await fs.writeFile(path.join(src, "b.txt"), "y");

    const res = await organize(src, [{ dest: path.join(tmp, "Text"), files: [fi(src, "a.txt"), fi(src, "b.txt")] }], {
      move: true, sameName: "suffix", historyDir,
    });
    expect(res.organized).toBe(2);
    expect(res.failed).toHaveLength(0);
    expect(await fs.readdir(path.join(tmp, "Text"))).toEqual(["a.txt", "b.txt"]);
    expect(await fs.readdir(src)).toEqual([]);
    const log = await fs.readFile(res.historyFile, "utf8");
    expect(log).toContain(`${OP.moved} - ${path.join(src, "a.txt")} -> ${path.join(tmp, "Text", "a.txt")}`);
    expect(log).toContain("DIRS - ");
  });

  it("copies files when move=false", async () => {
    await setup();
    const src = path.join(tmp, "src");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "x");
    const res = await organize(src, [{ dest: path.join(tmp, "out"), files: [fi(src, "a.txt")] }], {
      move: false, sameName: "suffix", historyDir,
    });
    expect(res.copied).toBe(1);
    expect(await fs.readdir(src)).toEqual(["a.txt"]); // source intact
    expect(await fs.readdir(path.join(tmp, "out"))).toEqual(["a.txt"]);
  });

  it("organizes large batches without any cap", async () => {
    await setup();
    const src = path.join(tmp, "src");
    await fs.mkdir(src);
    const files = Array.from({ length: 2325 }, (_, i) => fi(src, `f${i}.txt`));
    for (const f of files) await fs.writeFile(f.path, "x");
    const res = await organize(src, [{ dest: path.join(tmp, "out"), files }], {
      move: true, sameName: "suffix", historyDir,
    });
    expect(res.organized).toBe(2325);
    expect(res.failed).toHaveLength(0);
    expect(await fs.readdir(src)).toHaveLength(0);
  });

  it("reports progress for every file, skipped ones included", async () => {
    await setup();
    const src = path.join(tmp, "src");
    const dest = path.join(tmp, "out");
    await fs.mkdir(src);
    await fs.mkdir(dest);
    await fs.writeFile(path.join(src, "a.txt"), "x");
    await fs.writeFile(path.join(src, "b.txt"), "y");
    await fs.writeFile(path.join(dest, "b.txt"), "old"); // keep policy skips b
    const seen: number[][] = [];
    const res = await organize(src, [{ dest, files: [fi(src, "a.txt"), fi(src, "b.txt")] }], {
      move: true, sameName: "keep", historyDir,
      onProgress: (done, total) => seen.push([done, total]),
    });
    expect(res.organized).toBe(1);
    expect(seen).toEqual([[1, 2], [2, 2]]);
  });

  it("isolates failures without aborting the batch", async () => {
    await setup();
    const src = path.join(tmp, "src");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "good.txt"), "x");
    const ghost = fi(src, "gone.txt"); // never existed → op fails
    await fs.writeFile(path.join(src, "good2.txt"), "y");
    const res = await organize(src, [{ dest: path.join(tmp, "out"), files: [fi(src, "good.txt"), ghost, fi(src, "good2.txt")] }], {
      move: true, sameName: "suffix", historyDir,
    });
    expect(res.organized).toBe(2);
    expect(res.failed).toEqual([{ path: ghost.path, error: expect.any(String) }]);
  });
});

describe("resolveCollision", () => {
  it("suffixes duplicates", async () => {
    await setup();
    const dir = path.join(tmp, "d");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "a.txt"), "1");
    const t1 = await resolveCollision(dir, "a.txt", "suffix");
    expect(t1).toBe(path.join(dir, "a (1).txt"));
    await fs.writeFile(t1!, "2");
    const t2 = await resolveCollision(dir, "a.txt", "suffix");
    expect(t2).toBe(path.join(dir, "a (2).txt"));
  });
  it("keep skips, overwrite replaces", async () => {
    await setup();
    const dir = path.join(tmp, "d");
    await fs.mkdir(dir);
    await fs.writeFile(path.join(dir, "a.txt"), "1");
    expect(await resolveCollision(dir, "a.txt", "keep")).toBeNull();
    expect(await resolveCollision(dir, "a.txt", "overwrite")).toBe(path.join(dir, "a.txt"));
  });
});
