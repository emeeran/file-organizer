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
        "DIRS - /y|/z",
      ].join("\n")
    );
    expect(parsed.ops).toHaveLength(5);
    expect(parsed.undone.has("/y/a")).toBe(true);
    expect(parsed.dirs).toEqual(["/y", "/z"]);
    const failed = parsed.ops.find((o) => o.kind === "FAILED");
    expect(failed?.error).toBe("EACCES: permission denied");
  });
});
