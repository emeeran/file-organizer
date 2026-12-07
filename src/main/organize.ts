import { promises as fs } from "node:fs";
import path from "node:path";
import type { FileInfo, OrganizeResult, SameName } from "./types";
import { sanitizeSegment } from "./rules";

export interface OrganizePlan {
  dest: string; // absolute destination folder
  files: FileInfo[];
}

export interface OrganizeOptions {
  move: boolean;
  sameName: SameName;
  historyDir: string; // appData/<app>/history root
  onProgress?: (done: number, total: number) => void;
}

// History log format (PRD FR-9.1): one line per completed op, written immediately
// so a kill mid-run leaves only completed moves in the log (NFR-7).
export const OP = {
  moved: "ORGANIZED",
  copied: "COPIED",
  failed: "FAILED",
  skipped: "SKIPPED",
  undone: "UNDONE",
} as const;

/** Folder holding a source dir's run logs: keyed by its leaf name. Listing and undo use the same rule. */
export function historyDirFor(srcDir: string, historyDir: string): string {
  return path.join(historyDir, sanitizeSegment(path.basename(srcDir)) || "disk");
}

export function historyFileFor(srcDir: string, historyDir: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return path.join(historyDirFor(srcDir, historyDir), `${stamp}.txt`);
}

/** Resolve a collision according to policy; returns target path or null (keep = skip). */
export async function resolveCollision(dir: string, fileName: string, policy: SameName): Promise<string | null> {
  const target = path.join(dir, fileName);
  try {
    await fs.access(target);
  } catch {
    return target; // free
  }
  if (policy === "overwrite") return target;
  if (policy === "keep") return null;
  // suffix: "name (1).ext", "name (2).ext", …
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  for (let i = 1; i < 10_000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    try {
      await fs.access(candidate);
    } catch {
      return candidate;
    }
  }
  return null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (e) {
    // EXDEV (cross-device) fallback: copy + unlink (PRD FR-6.1)
    if ((e as NodeJS.ErrnoException).code === "EXDEV") {
      await fs.copyFile(src, dest);
      await fs.unlink(src);
    } else throw e;
  }
}

/** Organize a batch. History lines are appended per completed op. */
export async function organize(srcDir: string, plan: OrganizePlan[], opts: OrganizeOptions): Promise<OrganizeResult> {
  const historyFile = historyFileFor(srcDir, opts.historyDir);
  await fs.mkdir(path.dirname(historyFile), { recursive: true });
  await fs.writeFile(historyFile, `# organize - ${srcDir} - ${opts.move ? "move" : "copy"}\n`, "utf8");

  const result: OrganizeResult = { organized: 0, copied: 0, failed: [], historyFile };
  const createdDirs = new Set<string>();
  const verb = opts.move ? OP.moved : OP.copied;
  const total = plan.reduce((n, group) => n + (group.dest ? group.files.length : 0), 0);
  let done = 0;

  for (const group of plan) {
    if (!group.dest) continue; // no destination computed
    for (const f of group.files) {
      try {
        // record dirs this run creates (leaf + missing parents), bounded at srcDir (FR-6.6)
        let probe = group.dest;
        const boundary = (p: string) => p === srcDir || srcDir.startsWith(p + path.sep); // srcDir or any ancestor
        while (!boundary(probe) && path.dirname(probe) !== probe) {
          if (await exists(probe)) break; // parent exists → nothing above to record
          createdDirs.add(probe);
          probe = path.dirname(probe);
        }
        await fs.mkdir(group.dest, { recursive: true });
        createdDirs.add(group.dest);
        const target = await resolveCollision(group.dest, path.basename(f.path), opts.sameName);
        if (target === null) {
          await fs.appendFile(historyFile, `${OP.skipped} - ${f.path} -> ${group.dest}\n`);
          opts.onProgress?.(++done, total);
          continue;
        }
        if (opts.move) await moveFile(f.path, target);
        else await fs.copyFile(f.path, target);
        await fs.appendFile(historyFile, `${verb} - ${f.path} -> ${target}\n`);
        if (opts.move) result.organized++;
        else result.copied++;
      } catch (e) {
        const error = String((e as Error).message);
        result.failed.push({ path: f.path, error });
        try {
          await fs.appendFile(historyFile, `${OP.failed} - ${f.path} -> ${group.dest} - ${error}\n`);
        } catch {
          /* history write failure must not mask the op failure */
        }
      }
      opts.onProgress?.(++done, total);
    }
  }

  await fs.appendFile(historyFile, `DIRS - ${[...createdDirs].join("|")}\n`);
  return result;
}

/** Organize a single file (auto-organize path). Appends to an auto history file. */
export async function organizeSingle(
  f: FileInfo,
  destDir: string,
  opts: { move: boolean; sameName: SameName; historyFile: string }
): Promise<{ ok: boolean; target?: string; error?: string }> {
  try {
    await fs.mkdir(destDir, { recursive: true });
    const target = await resolveCollision(destDir, path.basename(f.path), opts.sameName);
    if (target === null) return { ok: false, error: "exists (keep policy)" };
    if (opts.move) await moveFile(f.path, target);
    else await fs.copyFile(f.path, target);
    await fs.appendFile(
      opts.historyFile,
      `${opts.move ? OP.moved : OP.copied} - ${f.path} -> ${target}\n`
    );
    return { ok: true, target };
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}
