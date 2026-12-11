import { promises as fs } from "node:fs";
import fsSync from "node:fs";
import path from "node:path";
import type { FileInfo, SameName } from "./types";
import { organizeSingle } from "./organize";
import { matchRules, isAbsoluteDest, type Rule, type RuleCtx } from "./rules";
import { typeForExt } from "./fileinfo";

export interface AutoRule {
  id: string;
  src: string;
  dest: string; // base destination (templates expanded per file)
  rules: Rule[];
  on: boolean;
}

export type AutoEvent = { type: "organized" | "stopped"; ruleId?: string; file?: string; error?: string };

interface WatchState {
  rule: AutoRule;
  watcher: fsSync.FSWatcher;
}

// browsers, torrent and download managers write under these names until done
const TEMP_SUFFIXES = [
  ".tmp", ".temp", ".part", ".partial", ".crdownload", ".download", ".opdownload",
  ".!qb", ".!ut", ".aria2", ".filepart", ".dtapart", ".swp",
];

/** Files that are still being written or are editor/OS scratch files. */
export function isTempName(name: string): boolean {
  const n = name.toLowerCase();
  const base = path.basename(n);
  return n.endsWith("~") || base.startsWith(".~") || base.startsWith("~$") || base === ".ds_store"
    || base === "desktop.ini" || base === "thumbs.db" || TEMP_SUFFIXES.some((s) => n.endsWith(s));
}

/** Is `p` inside (or equal to) `dir`? Component-wise, so /x/Sorted2 is not inside /x/Sorted. */
export function isInside(p: string, dir: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(p));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Auto-organize: fs.watch(recursive) per rule; matched new/changed files are
 * moved/copied to their rule destination (PRD FR-8). Events are handled one at a
 * time, and only once a file has stopped changing, so a download in progress is
 * never moved and two same-name arrivals can't race for one target.
 */
export class AutoOrganizer {
  private watchers = new Map<string, WatchState>();
  private pending = new Set<string>(); // paths waiting to settle or be organized
  private queue: Promise<void> = Promise.resolve();
  private paused = 0;
  onChange: ((event: AutoEvent) => void) | null = null;

  constructor(
    private deps: {
      appRoot: string;
      storeFile: string;
      sameName: () => SameName;
      move: () => boolean;
      sanitizeNames?: () => boolean;
      ctx: () => RuleCtx;
      settleMs?: number; // how long size+mtime must stay unchanged (default 2 s)
      maxWaitMs?: number; // give up on a file that keeps changing (default 30 min)
    }
  ) {}

  async load(): Promise<AutoRule[]> {
    try {
      const rules = JSON.parse(await fs.readFile(this.deps.storeFile, "utf8"));
      return Array.isArray(rules) ? rules : [];
    } catch {
      return [];
    }
  }

  async save(rules: AutoRule[]): Promise<void> {
    await fs.mkdir(path.dirname(this.deps.storeFile), { recursive: true });
    const tmp = `${this.deps.storeFile}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(rules, null, 2), "utf8");
    await fs.rename(tmp, this.deps.storeFile);
  }

  /** Why a rule cannot run, or null when it can. */
  static problem(rule: AutoRule): string | null {
    if (!rule.src || !path.isAbsolute(rule.src)) return "watch folder must be an absolute path";
    if (!rule.dest || !isAbsoluteDest(rule.dest)) return "destination must be an absolute path";
    if (!rule.rules?.some((r) => r.on)) return "no enabled conditions";
    if (isInside(rule.src, rule.dest)) return "watch folder is inside the destination";
    return null;
  }

  async start(rule: AutoRule, historyFile: string): Promise<void> {
    this.stop(rule.id);
    const problem = AutoOrganizer.problem(rule);
    if (problem) throw new Error(problem);
    const st = await fs.stat(rule.src); // throws if the folder is gone
    if (!st.isDirectory()) throw new Error(`not a folder: ${rule.src}`);
    const watcher = fsSync.watch(rule.src, { recursive: true }, (_event, filename) => {
      if (!filename || this.paused > 0 || isTempName(filename)) return;
      const full = path.join(rule.src, filename);
      if (isInside(full, rule.dest) || this.pending.has(full)) return; // our own output / already queued
      this.pending.add(full);
      this.queue = this.queue
        .then(() => this.handle(rule, full, historyFile))
        .catch(() => undefined)
        .finally(() => this.pending.delete(full));
    });
    watcher.on("error", (e) => {
      // folder deleted / drive unmounted: stop and tell the UI instead of looking alive
      this.stop(rule.id);
      this.onChange?.({ type: "stopped", ruleId: rule.id, error: String((e as Error).message) });
    });
    this.watchers.set(rule.id, { rule, watcher });
  }

  /** Wait until size and mtime stop changing; null if the file vanished or never settled. */
  private async settled(file: string): Promise<fsSync.Stats | null> {
    const settle = this.deps.settleMs ?? 2000;
    const deadline = Date.now() + (this.deps.maxWaitMs ?? 30 * 60_000);
    let prev = await fs.stat(file).catch(() => null);
    while (prev && Date.now() < deadline) {
      await delay(settle);
      const cur = await fs.stat(file).catch(() => null);
      if (!cur) return null;
      if (cur.size === prev.size && cur.mtimeMs === prev.mtimeMs) return cur;
      prev = cur;
    }
    return null;
  }

  private async handle(rule: AutoRule, full: string, historyFile: string): Promise<void> {
    if (!this.watchers.has(rule.id) || this.paused > 0) return;
    try {
      const st = await this.settled(full);
      if (!st || st.isDirectory() || this.paused > 0) return;
      const ext = path.extname(full).slice(1).toLowerCase();
      const info: FileInfo = {
        path: full, dir: path.dirname(full),
        name: path.basename(full, path.extname(full)),
        ext, type: typeForExt(ext), size: st.size, mtime: st.mtimeMs,
        ctime: st.birthtimeMs || st.mtimeMs, atime: st.atimeMs, isDir: false,
      };
      const { matched } = await matchRules([info], { version: 1, combine: "or", dirsFromRules: false, rules: rule.rules }, this.deps.ctx());
      const hit = matched.get(full);
      if (!hit) return;

      // a condition without its own destination sends files to the rule's destination
      const destDir = !hit.dest ? rule.dest : isAbsoluteDest(hit.dest) ? hit.dest : path.join(rule.dest, hit.dest);
      if (isInside(destDir, rule.src) && isInside(path.dirname(full), destDir)) return; // already there
      const res = await organizeSingle(info, destDir, {
        move: this.deps.move(), sameName: this.deps.sameName(), historyFile,
        sanitizeNames: this.deps.sanitizeNames?.() ?? false,
      });
      this.onChange?.({ type: "organized", ruleId: rule.id, file: full, error: res.ok ? undefined : res.error });
    } catch (e) {
      this.onChange?.({ type: "organized", ruleId: rule.id, file: full, error: String((e as Error).message) });
    }
  }

  /** Stop reacting to file events while a manual organize/undo runs, so the
   *  watchers don't re-move files that run just placed. */
  async pause<T>(fn: () => Promise<T>): Promise<T> {
    this.paused++;
    try {
      return await fn();
    } finally {
      await delay(250); // let the run's own fs events drain before listening again
      this.paused--;
    }
  }

  stop(ruleId: string): void {
    const w = this.watchers.get(ruleId);
    if (w) {
      w.watcher.close();
      this.watchers.delete(ruleId);
    }
  }

  async stopAll(): Promise<void> {
    for (const id of [...this.watchers.keys()]) this.stop(id);
  }

  isRunning(ruleId: string): boolean {
    return this.watchers.has(ruleId);
  }

  /** Wait for queued events to finish (tests). */
  async idle(): Promise<void> {
    await this.queue;
  }
}
