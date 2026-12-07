import { promises as fs } from "node:fs";
import path from "node:path";
import type { FileInfo } from "./types";
import { sizeBucket, typeForExt } from "./fileinfo";

export interface ScanResult {
  files: FileInfo[]; // files only
  dirs: FileInfo[]; // subdirectories
  errors: { path: string; error: string }[];
}

const CONCURRENCY = 16;

/** Walk a directory tree. Symlinks are skipped (loop safety). */
export async function scanDir(
  root: string, recursive: boolean, onProgress?: (found: number) => void
): Promise<ScanResult> {
  const files: FileInfo[] = [];
  const dirs: FileInfo[] = [];
  const errors: { path: string; error: string }[] = [];

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      errors.push({ path: dir, error: String((e as Error).message) });
      return;
    }

    // stat in bounded batches to keep memory + fd pressure flat (NFR-3)
    for (let i = 0; i < entries.length; i += CONCURRENCY) {
      const batch = entries.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (entry) => {
          const full = path.join(dir, entry.name);
          try {
            if (entry.isSymbolicLink()) return; // skip symlinks: loop safety
            if (entry.isDirectory()) {
              const st = await fs.stat(full);
              const info: FileInfo = {
                path: full, dir, name: entry.name, ext: "",
                type: "folder", size: 0,
                mtime: st.mtimeMs, ctime: st.ctimeMs, atime: st.atimeMs, isDir: true,
              };
              dirs.push(info);
              if (recursive) await walk(full);
              return;
            }
            const st = await fs.stat(full);
            const ext = path.extname(entry.name).slice(1).toLowerCase();
            const info: FileInfo = {
              path: full, dir, name: path.basename(entry.name, path.extname(entry.name)),
              ext, type: typeForExt(ext), size: st.size,
              mtime: st.mtimeMs, ctime: st.ctimeMs, atime: st.atimeMs, isDir: false,
            };
            files.push(info);
          } catch (e) {
            errors.push({ path: full, error: String((e as Error).message) });
          }
        })
      );
      onProgress?.(files.length);
    }
  }

  await walk(root);
  return { files, dirs, errors };
}

/** Group files by mode (FR-2.2). Rules/EXIF/tag/content grouping live in their engines. */
export function groupFiles(
  files: FileInfo[],
  mode: "type" | "ext" | "size" | "date"
): Map<string, FileInfo[]> {
  const groups = new Map<string, FileInfo[]>();
  const push = (key: string, f: FileInfo) => {
    const arr = groups.get(key) ?? [];
    arr.push(f);
    groups.set(key, arr);
  };
  for (const f of files) {
    switch (mode) {
      case "type": push(f.type, f); break;
      case "ext": push(f.ext ? f.ext.toUpperCase() : "no extension", f); break;
      case "size": push(sizeBucket(f.size), f); break;
      case "date": push(dateBucket(f.mtime), f); break;
    }
  }
  return groups;
}

function dateBucket(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}
