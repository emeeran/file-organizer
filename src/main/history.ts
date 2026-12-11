import { promises as fs } from "node:fs";
import path from "node:path";
import type { UndoResult } from "./types";
import { OP, historyDirFor, legacyHistoryDirFor, moveFile, nextFreeName } from "./organize";

export interface HistoryOp {
  kind: string; // ORGANIZED | COPIED | REPLACED | FAILED | SKIPPED | UNDONE
  src: string;
  dest: string;
  error?: string;
}

export interface ParsedHistory {
  ops: HistoryOp[];
  dirs: string[]; // dirs created by the organize run (DIRS line)
  undone: Set<string>; // dest paths already reverted
  removedDirs: string[]; // source folders the run deleted after emptying them (REMOVED lines)
}

export function parseHistory(content: string): ParsedHistory {
  const ops: HistoryOp[] = [];
  const dirs: string[] = [];
  const undone = new Set<string>();
  const removedDirs: string[] = [];

  for (const line of content.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("DIRS - ")) {
      for (const d of t.slice(7).split("|")) if (d) dirs.push(d);
      continue;
    }
    if (t.startsWith(`${OP.removedDir} - `)) {
      removedDirs.push(t.slice(OP.removedDir.length + 3));
      continue;
    }
    const sp = t.indexOf(" - ");
    if (sp < 0) continue;
    const kind = t.slice(0, sp);
    const rest = t.slice(sp + 3);
    const arrow = rest.indexOf(" -> ");
    if (arrow < 0) continue;
    const a = rest.slice(0, arrow);
    const b = rest.slice(arrow + 4);
    if (kind === OP.undone) {
      undone.add(a); // UNDONE - <dest> -> <src>
      ops.push({ kind, src: b, dest: a });
    } else {
      const dash = b.indexOf(" - "); // FAILED - src -> dest - error
      if (dash >= 0 && kind === OP.failed) {
        ops.push({ kind, src: a, dest: b.slice(0, dash), error: b.slice(dash + 3) });
      } else {
        ops.push({ kind, src: a, dest: b });
      }
    }
  }
  return { ops, dirs, undone, removedDirs };
}

export async function readHistoryFile(file: string): Promise<ParsedHistory> {
  const content = await fs.readFile(file, "utf8");
  return parseHistory(content);
}

async function occupied(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Revert one history file, newest op first: moved files go back (never over a file that
 *  now sits at the original path — that one wins and ours is restored under a new name),
 *  copies are deleted, and files the overwrite policy replaced come back from the backup. */
export async function undoHistoryFile(
  file: string, onProgress?: (done: number, total: number) => void
): Promise<UndoResult> {
  const parsed = await readHistoryFile(file);
  const result: UndoResult = { reverted: 0, restoredAs: [], failed: [], removedEmptyDirs: [] };
  const done = new Set<string>(); // dest paths already handled
  const ops = parsed.ops.filter((o) => o.kind === OP.moved || o.kind === OP.copied || o.kind === OP.replaced);
  let seen = 0;

  // folders the run deleted come back first, even ones that only held other folders
  for (const dir of parsed.removedDirs) await fs.mkdir(dir, { recursive: true }).catch(() => undefined);

  for (const op of [...ops].reverse()) {
    onProgress?.(++seen, ops.length);
    if (parsed.undone.has(op.dest) || done.has(op.dest)) continue;
    done.add(op.dest);
    try {
      let back = op.src;
      if (op.kind === OP.copied) {
        await fs.unlink(op.dest); // undo a copy = remove the created copy
      } else {
        await fs.mkdir(path.dirname(op.src), { recursive: true });
        if (await occupied(op.src)) {
          const free = await nextFreeName(path.dirname(op.src), path.basename(op.src));
          if (!free) throw new Error(`original path is taken: ${op.src}`);
          back = free;
        }
        await moveFile(op.dest, back); // cross-device safe, never replaces an existing file
        if (back !== op.src) result.restoredAs.push({ path: op.src, as: back });
      }
      await fs.appendFile(file, `${OP.undone} - ${op.dest} -> ${back}\n`);
      if (op.kind !== OP.replaced) result.reverted++;
    } catch (e) {
      result.failed.push({ path: op.dest, error: String((e as Error).message) });
    }
  }

  // remove now-empty app-created dirs (deepest first, never recursive-delete)
  const ordered = [...parsed.dirs, file.replace(/\.txt$/, ".replaced")].sort((a, b) => b.length - a.length);
  for (const dir of ordered) {
    try {
      await fs.rmdir(dir); // fails (non-empty) → left alone, by design
      if (parsed.dirs.includes(dir)) result.removedEmptyDirs.push(dir);
    } catch {
      /* not empty or gone — fine */
    }
  }
  return result;
}

/** The source folder a run log belongs to, from its "# organize - <dir> - move" header. */
async function logSource(file: string): Promise<string | null> {
  try {
    const fh = await fs.open(file, "r");
    try {
      const buf = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const first = buf.toString("utf8", 0, bytesRead).split("\n")[0];
      const m = /^# organize - (.*) - (?:move|copy)$/.exec(first);
      return m ? m[1] : null;
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

async function txtFiles(dir: string): Promise<string[]> {
  try {
    return (await fs.readdir(dir)).filter((f) => f.endsWith(".txt")).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/** Logs from the old per-leaf-name layout that really belong to `srcDir`. */
async function legacyLogs(historyRoot: string, srcDir: string): Promise<string[]> {
  const legacy = legacyHistoryDirFor(srcDir, historyRoot);
  if (legacy === historyDirFor(srcDir, historyRoot)) return [];
  const out: string[] = [];
  for (const f of await txtFiles(legacy)) {
    if ((await logSource(f)) === srcDir) out.push(f);
  }
  return out;
}

export async function listHistory(historyRoot: string, srcDir: string): Promise<string[]> {
  const files = [...(await txtFiles(historyDirFor(srcDir, historyRoot))), ...(await legacyLogs(historyRoot, srcDir))];
  return files.sort((a, b) => path.basename(b).localeCompare(path.basename(a)));
}

/** Delete one run log (and the backups its overwrites kept — undo is no longer possible). */
export async function deleteHistoryFile(file: string): Promise<void> {
  await fs.unlink(file);
  await fs.rm(file.replace(/\.txt$/, ".replaced"), { recursive: true, force: true });
}

export async function clearHistory(historyRoot: string, srcDir: string): Promise<void> {
  await fs.rm(historyDirFor(srcDir, historyRoot), { recursive: true, force: true });
  for (const f of await legacyLogs(historyRoot, srcDir)) await deleteHistoryFile(f);
}
