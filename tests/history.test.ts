import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { organize } from "../src/main/organize";
import { clearHistory, listHistory, parseHistory, undoHistoryFile } from "../src/main/history";

let tmp: string;
let historyDir: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-hist-"));
  historyDir = path.join(tmp, "history");
  await fs.mkdir(historyDir, { recursive: true });
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function fi(dir: string, name: string) {
  return {
    path: path.join(dir, name), dir, name: path.basename(name, path.extname(name)),
    ext: path.extname(name).slice(1), type: "other", size: 1, mtime: 0, ctime: 0, atime: 0, isDir: false,
  };
}

describe("history", () => {
  it("round-trips move + undo across restart-style fresh reads", async () => {
    const src = path.join(tmp, "src"), dest = path.join(tmp, "out");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "a");
    await fs.writeFile(path.join(src, "b.txt"), "b");

    const res = await organize(src, [{ dest, files: [fi(src, "a.txt"), fi(src, "b.txt")] }],
      { move: true, sameName: "suffix", historyDir });
    expect(res.organized).toBe(2);

    // fresh read (app restart simulation)
    const parsed = await (async () => {
      const { readHistoryFile } = await import("../src/main/history");
      return readHistoryFile(res.historyFile);
    })();
    expect(parsed.ops.filter((o) => o.kind === "ORGANIZED")).toHaveLength(2);
    expect(parsed.dirs).toContain(dest);

    const undo = await undoHistoryFile(res.historyFile);
    expect(undo.reverted).toBe(2);
    expect(await fs.readdir(src).then((r) => r.sort())).toEqual(["a.txt", "b.txt"]);
    // app-created dirs (out was created by the run) are removed when empty
    await expect(fs.access(dest)).rejects.toThrow();

    // second undo run is a no-op (already undone)
    const undo2 = await undoHistoryFile(res.historyFile);
    expect(undo2.reverted).toBe(0);
  });

  it("undo of copies deletes only the copies", async () => {
    const src = path.join(tmp, "src"), dest = path.join(tmp, "out");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "original");
    const res = await organize(src, [{ dest, files: [fi(src, "a.txt")] }],
      { move: false, sameName: "suffix", historyDir });
    expect(res.copied).toBe(1);

    const undo = await undoHistoryFile(res.historyFile);
    expect(undo.reverted).toBe(1);
    expect(await fs.readFile(path.join(src, "a.txt"), "utf8")).toBe("original"); // source intact
    expect(undo.removedEmptyDirs).toContain(dest); // copy removed, empty dir cleaned
  });

  it("partial undo respects already-undone entries", async () => {
    const src = path.join(tmp, "src"), dest = path.join(tmp, "out");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "a");
    await fs.writeFile(path.join(src, "b.txt"), "b");
    const res = await organize(src, [{ dest, files: [fi(src, "a.txt"), fi(src, "b.txt")] }],
      { move: true, sameName: "suffix", historyDir });

    // manually restore one file outside the undo engine (user did it by hand)
    await fs.rename(path.join(dest, "a.txt"), path.join(src, "a.txt"));

    const undo = await undoHistoryFile(res.historyFile);
    expect(undo.reverted).toBe(1); // only b.txt
    expect(undo.failed).toHaveLength(1); // a.txt's logged dest missing → counted as not reverted
    expect(await fs.readdir(src).then((r) => r.sort())).toEqual(["a.txt", "b.txt"]);
  });

  it("cleans up empty created dirs after undo", async () => {
    const src = path.join(tmp, "src"), dest = path.join(tmp, "out/2024/03");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "a");
    const res = await organize(src, [{ dest, files: [fi(src, "a.txt")] }],
      { move: true, sameName: "suffix", historyDir });
    await undoHistoryFile(res.historyFile);
    // nested empty dirs (created by us) removed
    await expect(fs.access(path.join(tmp, "out/2024/03"))).rejects.toThrow();
  });

  it("removes source folders a move emptied, and undo brings them back", async () => {
    const src = path.join(tmp, "src"), dest = path.join(tmp, "out");
    const deep = path.join(src, "a/b"), kept = path.join(src, "keep"), pre = path.join(src, "was-empty");
    await fs.mkdir(deep, { recursive: true });
    await fs.mkdir(kept);
    await fs.mkdir(pre); // empty before the run: not ours to delete
    await fs.writeFile(path.join(deep, "x.txt"), "x");
    await fs.writeFile(path.join(src, "top.txt"), "t");
    await fs.writeFile(path.join(kept, "y.txt"), "y");
    await fs.writeFile(path.join(kept, "stay.dat"), "s");
    const res = await organize(src, [{ dest, files: [fi(deep, "x.txt"), fi(src, "top.txt"), fi(kept, "y.txt")] }],
      { move: true, sameName: "suffix", historyDir, removeEmptyDirs: true });

    expect(res.removedDirs).toEqual([deep, path.join(src, "a")]);
    expect((await fs.readdir(src)).sort()).toEqual(["keep", "was-empty"]); // src itself stays

    const undo = await undoHistoryFile(res.historyFile);
    expect(undo.failed).toEqual([]);
    expect(await fs.readFile(path.join(deep, "x.txt"), "utf8")).toBe("x");
    expect(await fs.readFile(path.join(src, "top.txt"), "utf8")).toBe("t");
  });

  it("leaves emptied folders alone when the option is off", async () => {
    const src = path.join(tmp, "src"), sub = path.join(src, "sub");
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(sub, "x.txt"), "x");
    const res = await organize(src, [{ dest: path.join(tmp, "out"), files: [fi(sub, "x.txt")] }],
      { move: true, sameName: "suffix", historyDir });
    expect(res.removedDirs).toEqual([]);
    await fs.access(sub);
  });

  it("lists and clears a run's log under the folder it organized", async () => {
    const src = path.join(tmp, "src");
    await fs.mkdir(src);
    await fs.writeFile(path.join(src, "a.txt"), "a");
    const res = await organize(src, [{ dest: path.join(tmp, "out"), files: [fi(src, "a.txt")] }],
      { move: true, sameName: "suffix", historyDir });
    expect(await listHistory(historyDir, src)).toEqual([res.historyFile]);
    await clearHistory(historyDir, src);
    expect(await listHistory(historyDir, src)).toEqual([]);
  });
});

describe("parseHistory", () => {
  it("parses all line kinds", () => {
    const parsed = parseHistory(
      [
        "# organize - /x - move",
        "ORGANIZED - /x/a -> /y/a",
        "COPIED - /x/b -> /y/b",
        "FAILED - /x/c -> /y/c - EACCES: permission denied",
        "SKIPPED - /x/d -> /y/",
        "UNDONE - /y/a -> /x/a",
        "REMOVED - /x/old dir",
        "DIRS - /y|/z",
      ].join("\n")
    );
    expect(parsed.ops).toHaveLength(5);
    expect(parsed.undone.has("/y/a")).toBe(true);
    expect(parsed.dirs).toEqual(["/y", "/z"]);
    expect(parsed.removedDirs).toEqual(["/x/old dir"]);
    const failed = parsed.ops.find((o) => o.kind === "FAILED");
    expect(failed?.error).toBe("EACCES: permission denied");
  });
});
