import { promises as fs } from "node:fs";
import path from "node:path";
import type { UndoResult } from "./types";
import { OP, historyDirFor } from "./organize";

export interface HistoryOp {
  kind: string; // ORGANIZED | COPIED | FAILED | SKIPPED | UNDONE
  src: string;
  dest: string;
  error?: string;
}

export interface ParsedHistory {
  ops: HistoryOp[];
  dirs: string[]; // dirs created by the organize run (DIRS line)
  undone: Set<string>; // dest paths already reverted
}

export function parseHistory(content: string): ParsedHistory {
  const ops: HistoryOp[] = [];
  const dirs: string[] = [];
  const undone = new Set<string>();

  for (const line of content.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (t.startsWith("DIRS - ")) {
      for (const d of t.slice(7).split("|")) if (d) dirs.push(d);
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
  return { ops, dirs, undone };
}

export async function readHistoryFile(file: string): Promise<ParsedHistory> {
  const content = await fs.readFile(file, "utf8");
  return parseHistory(content);
}

/** Revert one history file: moves back moved files, deletes copied files. */
export async function undoHistoryFile(
  file: string, onProgress?: (done: number, total: number) => void
): Promise<UndoResult> {
  const parsed = await readHistoryFile(file);
  const result: UndoResult = { reverted: 0, failed: [], removedEmptyDirs: [] };
  const done = new Set<string>(); // dest paths already handled
  let seen = 0;

  for (const op of parsed.ops) {
    if (op.kind !== OP.moved && op.kind !== OP.copied) continue;
    if (parsed.undone.has(op.dest) || done.has(op.dest)) continue;
    done.add(op.dest);
    try {
      if (op.kind === OP.copied) {
        await fs.unlink(op.dest); // undo a copy = remove the created copy
      } else {
        await fs.mkdir(path.dirname(op.src), { recursive: true });
        await fs.rename(op.dest, op.src);
      }
      await fs.appendFile(file, `${OP.undone} - ${op.dest} -> ${op.src}\n`);
      result.reverted++;
    } catch (e) {
      result.failed.push({ path: op.dest, error: String((e as Error).message) });
    }
    onProgress?.(++seen, parsed.ops.length);
  }

  // remove now-empty app-created dirs (deepest first, never recursive-delete)
  const ordered = [...parsed.dirs].sort((a, b) => b.length - a.length);
  for (const dir of ordered) {
    try {
      await fs.rmdir(dir); // fails (non-empty) → left alone, by design
      result.removedEmptyDirs.push(dir);
    } catch {
      /* not empty or gone — fine */
    }
  }
  return result;
}

export async function listHistory(historyRoot: string, srcDir: string): Promise<string[]> {
  const dir = historyDirFor(srcDir, historyRoot);
  try {
    const entries = await fs.readdir(dir);
    return entries.filter((f) => f.endsWith(".txt")).sort().reverse().map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export async function deleteHistoryFile(file: string): Promise<void> {
  await fs.unlink(file);
}

export async function clearHistory(historyRoot: string, dirName: string): Promise<void> {
  await fs.rm(historyDirFor(dirName, historyRoot), { recursive: true, force: true });
}
