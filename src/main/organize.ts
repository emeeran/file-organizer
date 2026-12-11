import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { FileInfo, OrganizeResult, SameName } from "./types";
import { sanitizeSegment } from "./rules";
import { sanitizeFileName } from "./paths";

export interface OrganizePlan {
  dest: string; // absolute destination folder
  files: FileInfo[];
}

export interface OrganizeOptions {
  move: boolean;
  sameName: SameName;
  historyDir: string; // appData/<app>/history root
  sanitizeNames?: boolean; // clean file names on the way (sanitizeFileName)
  removeEmptyDirs?: boolean; // move only: delete source subfolders left empty (never srcDir itself)
  onProgress?: (done: number, total: number) => void;
  shouldStop?: () => boolean; // cancel: stop before the next file (the log stays complete)
}

// History log format (PRD FR-9.1): one line per completed op, written immediately
// so a kill mid-run leaves only completed moves in the log (NFR-7).
export const OP = {
  moved: "ORGANIZED",
  copied: "COPIED",
  replaced: "REPLACED", // REPLACED - <target> -> <backup>: overwrite policy kept the old file
  failed: "FAILED",
  skipped: "SKIPPED",
  undone: "UNDONE",
  removedDir: "REMOVED", // REMOVED - <dir>: a source folder this run emptied, then deleted
} as const;

/** Folder holding a source dir's run logs: leaf name plus a hash of the full path,
 *  so /a/Photos and /b/Photos keep separate histories. Listing and undo use the same rule. */
export function historyDirFor(srcDir: string, historyDir: string): string {
  const leaf = sanitizeSegment(path.basename(srcDir)) || "disk";
  const hash = createHash("sha256").update(path.resolve(srcDir)).digest("hex").slice(0, 10);
  return path.join(historyDir, `${leaf}-${hash}`);
}

/** Pre-hash layout (one folder per leaf name, shared by same-named folders). Read-only now. */
export function legacyHistoryDirFor(srcDir: string, historyDir: string): string {
  return path.join(historyDir, sanitizeSegment(path.basename(srcDir)) || "disk");
}

export function historyFileFor(srcDir: string, historyDir: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 23); // millisecond resolution
  return path.join(historyDirFor(srcDir, historyDir), `${stamp}.txt`);
}

/** Create a run log exclusively: two runs in the same millisecond get distinct files. */
async function createHistoryFile(srcDir: string, historyDir: string, header: string): Promise<string> {
  const base = historyFileFor(srcDir, historyDir);
  await fs.mkdir(path.dirname(base), { recursive: true });
  for (let i = 0; ; i++) {
    const file = i === 0 ? base : base.replace(/\.txt$/, `-${i}.txt`);
    try {
      await fs.writeFile(file, header, { encoding: "utf8", flag: "wx" });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || i > 100) throw e;
    }
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a collision according to policy; returns target path or null (keep = skip). */
export async function resolveCollision(dir: string, fileName: string, policy: SameName): Promise<string | null> {
  const target = path.join(dir, fileName);
  if (!(await exists(target))) return target;
  if (policy === "overwrite") return target;
  if (policy === "keep") return null;
  return nextFreeName(dir, fileName);
}

/** "name (1).ext", "name (2).ext", … — first one that does not exist. */
export async function nextFreeName(dir: string, fileName: string): Promise<string | null> {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  for (let i = 1; i < 10_000; i++) {
    const candidate = path.join(dir, `${base} (${i})${ext}`);
    if (!(await exists(candidate))) return candidate;
  }
  return null;
}

const errCode = (e: unknown) => (e as NodeJS.ErrnoException).code ?? "";
// link() unsupported here (FAT/exFAT, some network shares) → fall back to rename
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EMLINK", "EINVAL", "EACCES"]);

/** Put `from` at `target` without ever replacing an existing file there: link() fails
 *  with EEXIST instead of overwriting, so two writers can't clobber each other. */
async function claim(from: string, target: string): Promise<void> {
  try {
    await fs.link(from, target);
  } catch (e) {
    if (!NO_LINK.has(errCode(e))) throw e; // EEXIST / EXDEV / ENOENT go to the caller
    if (await exists(target)) throw Object.assign(new Error(`EEXIST: ${target}`), { code: "EEXIST" });
    await fs.rename(from, target); // best effort: no atomic claim on this filesystem
    return;
  }
  try {
    await fs.unlink(from);
  } catch (e) {
    // source can't be removed (locked on Windows, read-only dir): undo our link, report the real error
    await fs.unlink(target).catch(() => undefined);
    throw e;
  }
}

/** Copy to a temp file next to the target, keep timestamps, then claim the target.
 *  A copy that fails half-way leaves no partial file under the real name. */
async function copyInto(src: string, target: string): Promise<void> {
  const tmp = path.join(path.dirname(target), `.${path.basename(target)}.fo-${randomBytes(4).toString("hex")}.tmp`);
  try {
    await fs.copyFile(src, tmp);
    const st = await fs.stat(src);
    await fs.utimes(tmp, st.atime, st.mtime);
    await claim(tmp, target);
  } catch (e) {
    await fs.rm(tmp, { force: true });
    throw e;
  }
}

/** Move a file, failing with EEXIST rather than replacing an existing target.
 *  Cross-device moves copy (timestamps kept) and only then remove the source. */
export async function moveFile(src: string, target: string): Promise<void> {
  try {
    await claim(src, target);
  } catch (e) {
    if (errCode(e) !== "EXDEV") throw e;
    await copyInto(src, target);
    await fs.unlink(src);
  }
}

export async function copyFile(src: string, target: string): Promise<void> {
  await copyInto(src, target);
}

/** The name a file gets at its destination. */
export function targetName(srcPath: string, sanitize = false): string {
  const name = path.basename(srcPath);
  return sanitize ? sanitizeFileName(name) : name;
}

const samePath = (a: string, b: string) =>
  process.platform === "win32" || process.platform === "darwin"
    ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() // case-insensitive by default
    : path.resolve(a) === path.resolve(b);

export interface PlaceResult {
  status: "done" | "skipped" | "in-place";
  target?: string;
  backup?: string; // where an overwritten file was kept
}

/**
 * Move or copy one file into `destDir`, honouring the same-name policy:
 * - a file already in `destDir` is left alone (re-running an organize is a no-op);
 * - "overwrite" first moves the existing file into `backupDir`, so undo can restore it;
 * - collisions that appear while we work (another writer) are retried, never clobbered.
 */
export async function placeFile(
  srcPath: string, destDir: string,
  opts: { move: boolean; sameName: SameName; backupDir: string; sanitizeNames?: boolean }
): Promise<PlaceResult> {
  if (samePath(path.dirname(srcPath), destDir)) return { status: "in-place" };
  await fs.mkdir(destDir, { recursive: true });
  const name = targetName(srcPath, opts.sanitizeNames);
  for (let attempt = 0; attempt < 20; attempt++) {
    let target = await resolveCollision(destDir, name, opts.sameName);
    if (target === null) return { status: "skipped" };
    if (samePath(target, srcPath)) return { status: "in-place" };
    let backup: string | undefined;
    if (await exists(target)) {
      // overwrite policy: keep the old file so the run stays reversible (FR-11.4)
      await fs.mkdir(opts.backupDir, { recursive: true });
      backup = (await resolveCollision(opts.backupDir, name, "suffix")) ?? undefined;
      if (!backup) throw new Error("no free backup name");
      await moveFile(target, backup);
    }
    try {
      if (opts.move) await moveFile(srcPath, target);
      else await copyFile(srcPath, target);
      return { status: "done", target, backup };
    } catch (e) {
      if (backup) await moveFile(backup, target).catch(() => undefined); // put it back
      if (errCode(e) !== "EEXIST") throw e;
      target = ""; // someone took the name meanwhile: resolve again
    }
  }
  throw new Error(`could not claim a free name for ${name}`);
}

/** Organize a batch. History lines are appended per completed op. */
export async function organize(srcDir: string, plan: OrganizePlan[], opts: OrganizeOptions): Promise<OrganizeResult> {
  const historyFile = await createHistoryFile(srcDir, opts.historyDir, `# organize - ${srcDir} - ${opts.move ? "move" : "copy"}\n`);
  const backupDir = historyFile.replace(/\.txt$/, ".replaced");

  const result: OrganizeResult = { organized: 0, copied: 0, skipped: 0, unchanged: 0, failed: [], removedDirs: [], historyFile };
  const vacated = new Set<string>(); // source folders a file was moved out of
  const createdDirs = new Set<string>();
  const verb = opts.move ? OP.moved : OP.copied;
  const total = plan.reduce((n, group) => n + (group.dest ? group.files.length : 0), 0);
  let done = 0;

  outer: for (const group of plan) {
    if (!group.dest) continue; // no destination computed
    for (const f of group.files) {
      if (opts.shouldStop?.()) {
        result.cancelled = true;
        break outer;
      }
      try {
        // record dirs this run creates (leaf + missing parents), bounded at srcDir (FR-6.6);
        // a destination that already existed is never recorded, so undo won't remove it
        let probe = group.dest;
        const boundary = (p: string) => p === srcDir || srcDir.startsWith(p + path.sep); // srcDir or any ancestor
        while (!boundary(probe) && path.dirname(probe) !== probe) {
          if (await exists(probe)) break; // parent exists → nothing above to record
          createdDirs.add(probe);
          probe = path.dirname(probe);
        }
        const res = await placeFile(f.path, group.dest, {
          move: opts.move, sameName: opts.sameName, backupDir, sanitizeNames: opts.sanitizeNames,
        });
        if (res.status === "in-place") {
          result.unchanged++;
        } else if (res.status === "skipped") {
          result.skipped++;
          await fs.appendFile(historyFile, `${OP.skipped} - ${f.path} -> ${group.dest}\n`);
        } else {
          if (res.backup) await fs.appendFile(historyFile, `${OP.replaced} - ${res.target} -> ${res.backup}\n`);
          await fs.appendFile(historyFile, `${verb} - ${f.path} -> ${res.target}\n`);
          if (opts.move) vacated.add(path.dirname(f.path));
          if (opts.move) result.organized++;
          else result.copied++;
        }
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

  if (opts.move && opts.removeEmptyDirs) {
    for (const dir of await removeVacatedDirs(srcDir, vacated)) {
      await fs.appendFile(historyFile, `${OP.removedDir} - ${dir}\n`);
      result.removedDirs.push(dir);
    }
  }

  await fs.appendFile(historyFile, `DIRS - ${[...createdDirs].join("|")}\n`);
  return result;
}

/** Delete the folders under `srcDir` that moving files out of left empty, and parents
 *  that became empty in turn. Deepest first, rmdir only (a non-empty folder stays put),
 *  never `srcDir` itself or anything outside it. Returns the folders removed. */
export async function removeVacatedDirs(srcDir: string, vacated: Iterable<string>): Promise<string[]> {
  const root = path.resolve(srcDir);
  const candidates = new Set<string>();
  for (const d of vacated) {
    for (let p = path.resolve(d); p.startsWith(root + path.sep); p = path.dirname(p)) candidates.add(p);
  }
  const removed: string[] = [];
  for (const dir of [...candidates].sort((a, b) => b.length - a.length)) {
    try {
      await fs.rmdir(dir); // ENOTEMPTY / ENOENT / EACCES → left alone
      removed.push(dir);
    } catch {
      /* not empty, gone or locked: keep it */
    }
  }
  return removed;
}

/** Organize a single file (auto-organize path). Appends to an auto history file. */
export async function organizeSingle(
  f: FileInfo,
  destDir: string,
  opts: { move: boolean; sameName: SameName; historyFile: string; sanitizeNames?: boolean }
): Promise<{ ok: boolean; target?: string; error?: string }> {
  try {
    const backupDir = opts.historyFile.replace(/\.txt$/, ".replaced");
    const res = await placeFile(f.path, destDir, {
      move: opts.move, sameName: opts.sameName, backupDir, sanitizeNames: opts.sanitizeNames,
    });
    if (res.status === "in-place") return { ok: false, error: "already in destination" };
    if (res.status === "skipped") return { ok: false, error: "exists (keep policy)" };
    if (res.backup) await fs.appendFile(opts.historyFile, `${OP.replaced} - ${res.target} -> ${res.backup}\n`);
    await fs.appendFile(opts.historyFile, `${opts.move ? OP.moved : OP.copied} - ${f.path} -> ${res.target}\n`);
    return { ok: true, target: res.target };
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}

export interface PreviewEntry {
  path: string;
  action: "move" | "copy" | "rename" | "replace" | "skip" | "in-place";
  target?: string; // final path for move/copy/rename/replace
}

/** Dry run of `organize`: what would happen to each file, without touching anything.
 *  Name clashes inside the batch itself (two "a.txt" into one folder) are accounted for. */
export async function previewPlan(
  plan: OrganizePlan[], opts: { move: boolean; sameName: SameName; sanitizeNames?: boolean }
): Promise<PreviewEntry[]> {
  const out: PreviewEntry[] = [];
  const claimed = new Set<string>(); // targets taken earlier in this batch
  const taken = async (p: string) => claimed.has(path.resolve(p)) || (await exists(p));
  for (const group of plan) {
    if (!group.dest) continue;
    for (const f of group.files) {
      if (samePath(path.dirname(f.path), group.dest)) {
        out.push({ path: f.path, action: "in-place" });
        continue;
      }
      const name = targetName(f.path, opts.sanitizeNames);
      let target = path.join(group.dest, name);
      let action: PreviewEntry["action"] = name !== path.basename(f.path) ? "rename" : opts.move ? "move" : "copy";
      if (await taken(target)) {
        if (opts.sameName === "keep") {
          out.push({ path: f.path, action: "skip", target });
          continue;
        }
        if (opts.sameName === "overwrite" && !claimed.has(path.resolve(target))) {
          action = "replace";
        } else {
          const ext = path.extname(name), base = path.basename(name, ext);
          for (let i = 1; await taken(target); i++) target = path.join(group.dest, `${base} (${i})${ext}`);
          action = "rename";
        }
      }
      claimed.add(path.resolve(target));
      out.push({ path: f.path, action, target });
    }
  }
  return out;
}
