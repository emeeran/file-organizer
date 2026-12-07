import { promises as fs } from "node:fs";
import fsSync from "node:fs";
import path from "node:path";
import type { FileInfo, SameName } from "./types";
import { organizeSingle } from "./organize";
import { matchRules, type Rule, type RuleCtx } from "./rules";

export interface AutoRule {
  id: string;
  src: string;
  dest: string; // base destination (templates expanded per file)
  rules: Rule[];
  on: boolean;
}

interface WatchState {
  rule: AutoRule;
  watcher: fsSync.FSWatcher;
  lastFire: Map<string, number>;
}

/**
 * Auto-organize: fs.watch(recursive) per rule; matched new/changed files are
 * moved/copied to their rule destination (PRD FR-8).
 */
export class AutoOrganizer {
  private watchers = new Map<string, WatchState>();
  onChange: ((event: { type: "organized" | "stopped"; file?: string; error?: string }) => void) | null = null;

  constructor(
    private deps: {
      appRoot: string;
      storeFile: string;
      sameName: () => SameName;
      move: () => boolean;
      ctx: () => RuleCtx;
    }
  ) {}

  async load(): Promise<AutoRule[]> {
    try {
      return JSON.parse(await fs.readFile(this.deps.storeFile, "utf8"));
    } catch {
      return [];
    }
  }

  async save(rules: AutoRule[]): Promise<void> {
    await fs.mkdir(path.dirname(this.deps.storeFile), { recursive: true });
    await fs.writeFile(this.deps.storeFile, JSON.stringify(rules, null, 2), "utf8");
  }

  async start(rule: AutoRule, historyFile: string): Promise<void> {
    this.stop(rule.id);
    const watcher = fsSync.watch(rule.src, { recursive: true }, async (event, filename) => {
      if (!filename) return;
      const full = path.join(rule.src, filename);
      const now = Date.now();
      const last = this.watchers.get(rule.id)?.lastFire.get(full) ?? 0;
      if (now - last < 500) return; // debounce editor temp-file churn
      this.watchers.get(rule.id)?.lastFire.set(full, now);
      if (/[~]$/.test(filename) || filename.endsWith(".tmp") || filename.endsWith(".part")) return;
      try {
        const st = await fs.stat(full).catch(() => null);
        if (!st || st.isDirectory()) return;
        // never re-organize files that live inside this rule's destination
        if (rule.dest && full.startsWith(rule.dest)) return;

        const info: FileInfo = {
          path: full, dir: path.dirname(full),
          name: path.basename(full, path.extname(full)),
          ext: path.extname(full).slice(1).toLowerCase(),
          type: "", size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, atime: st.atimeMs, isDir: false,
        };
        const { matched } = await matchRules([info], { version: 1, combine: "or", dirsFromRules: false, rules: rule.rules }, this.deps.ctx());
        const hit = matched.get(full);
        if (!hit || !hit.dest) return;

        const destDir = path.isAbsolute(hit.dest) ? hit.dest : path.join(rule.dest, hit.dest);
        const res = await organizeSingle(info, destDir, {
          move: this.deps.move(), sameName: this.deps.sameName(), historyFile,
        });
        if (res.ok) {
          this.onChange?.({ type: "organized", file: full });
        } else {
          this.onChange?.({ type: "organized", file: full, error: res.error });
        }
      } catch (e) {
        this.onChange?.({ type: "organized", file: full, error: String((e as Error).message) });
      }
    });
    watcher.on("error", () => { /* dir removed → stop */ });
    this.watchers.set(rule.id, { rule, watcher, lastFire: new Map() });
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
}
