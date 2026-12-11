import { execFile } from "node:child_process";
import type { FileInfo } from "./types";
import { sanitizeSegment } from "./paths";

// Tags via OS extended attributes (PRD FR-5 "Tag").
// shortcut: Linux reads user.xdg.tags; macOS Finder-tag plists and NTFS ADS are
// best-effort (raw plist not parsed) — full Finder-tag parsing when needed.

let probed: string[] | null = null; // commands available

export async function readTags(f: FileInfo): Promise<string[]> {
  if (probed === null) {
    probed = await Promise.all(["xattr", "getfattr"].map((cmd) =>
      new Promise<string | null>((res) => {
        execFile(cmd, ["--help"], { timeout: 2000 }, (err) => res(err ? null : cmd));
      })
    )).then((r) => r.filter(Boolean) as string[]);
  }
  const tools = probed ?? [];
  if (tools.includes("getfattr")) {
    // exits non-zero for every file without the attribute: that just means "no tags"
    const out = await run("getfattr", ["-n", "user.xdg.tags", "--only-values", f.path]).catch(() => "");
    if (out) return out.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (tools.includes("xattr") && process.platform === "darwin") {
    // Finder tags: binary plist of <string> entries — extract printable runs
    const out = await run("xattr", ["-p", "com.apple.metadata:_kMDItemUserTags", f.path]).catch(() => "");
    if (out) {
      const raw = Buffer.from(out.replace(/[^0-9a-f]/gi, ""), "hex");
      const text = raw.toString("latin1");
      return [...text.matchAll(/[A-Za-z0-9 \-_]{2,}/g)].map((m) => m[0].trim()).filter(Boolean);
    }
  }
  return [];
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 5000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(err);
      resolve(stdout);
    });
  });
}

/** Group key for a file's tags: one sanitized folder name (tags are untrusted metadata). */
export async function tagsGroup(f: FileInfo): Promise<string> {
  const tags = await readTags(f).catch(() => [] as string[]);
  return sanitizeSegment(tags.join(", ")) || "No tags";
}
