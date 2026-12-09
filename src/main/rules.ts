import type { FileInfo } from "./types";
import { nearestCity } from "./exif";

// PRD FR-5: full condition matrix. Pure functions — unit-testable without Electron.

export type RuleField =
  | "name" | "type" | "ext" | "size" | "path" | "content" | "tag"
  | "photo" | "audio"
  | "created" | "modified" | "accessed";

export interface Rule {
  id: string;
  field: RuleField;
  condition: string;
  value: string;
  dest: string; // static dest or template with placeholders; '' = dirs-from-rules
  on: boolean;
}

export interface RulesConfig {
  version: 1;
  combine: "or" | "and";
  dirsFromRules: boolean; // use matched value as folder name (FR-5.4)
  rules: Rule[];
}

export const DEFAULT_RULES: RulesConfig = { version: 1, combine: "or", dirsFromRules: false, rules: [] };

export interface RuleCtx {
  content?: (f: FileInfo) => Promise<string>;
  tags?: (f: FileInfo) => Promise<string[]>;
  exif?: (f: FileInfo) => Promise<Record<string, unknown> | null>;
  now?: number; // injectable clock for tests
}

// ---------- value parsing ----------

export function parseSize(human: string): number {
  const m = /^\s*([\d.]+)\s*([kmgtp]?i?b?)\s*$/i.exec(human.trim());
  if (!m) return NaN;
  const n = parseFloat(m[1]);
  const unit = (m[2] || "b").toLowerCase().replace("i", "");
  const mult: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3, tb: 1024 ** 4, pb: 1024 ** 5 };
  return n * (mult[unit] ?? 1);
}

function splitList(v: string): string[] {
  return v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function splitMulti(v: string): string[] {
  // values may be comma or pipe separated
  return v.split(/[,|]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// ---------- condition evaluation (sync fields) ----------

export function evalSync(field: RuleField, condition: string, value: string, f: FileInfo, now: number): boolean {
  switch (field) {
    case "name":
      return strCond(condition, value, f.name.toLowerCase());
    case "path":
      return strCond(condition, value, f.dir.toLowerCase());
    case "type":
      return condition === "is-not" ? f.type !== value.toLowerCase() : f.type === value.toLowerCase();
    case "ext":
      return condition === "is-not"
        ? !splitList(value).includes(f.ext)
        : splitList(value).includes(f.ext);
    case "size": {
      const target = parseSize(value);
      if (Number.isNaN(target)) return false;
      if (condition === "gt") return f.size > target;
      if (condition === "lt") return f.size < target;
      if (condition === "equals") return f.size === target;
      if (condition === "not-equals") return f.size !== target;
      return false;
    }
    case "created": return dateCond(condition, value, f.ctime, now);
    case "modified": return dateCond(condition, value, f.mtime, now);
    case "accessed": return dateCond(condition, value, f.atime, now);
    default:
      return false; // async fields handled separately
  }
}

function strCond(condition: string, value: string, hay: string): boolean {
  const needles = splitMulti(value);
  switch (condition) {
    case "contains": return needles.some((n) => hay.includes(n));
    case "not-contains": return !needles.some((n) => hay.includes(n));
    case "starts": return needles.some((n) => hay.startsWith(n));
    case "ends": return needles.some((n) => hay.endsWith(n));
    case "is": return needles.some((n) => hay === n);
    case "regex":
      try {
        return needles.some((n) => new RegExp(n, "i").test(hay));
      } catch {
        return false;
      }
    default:
      return false;
  }
}

const DAY = 24 * 60 * 60 * 1000;

export function dateCond(condition: string, value: string, ms: number, now: number): boolean {
  const d = new Date(ms);
  const day = (x: Date | number) => {
    const t = new Date(x);
    return Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  };
  const fileDay = day(ms);
  const nowD = new Date(now);
  switch (condition) {
    case "last-days": {
      const n = Math.abs(parseInt(value, 10) || 1) - 1;
      return fileDay > day(now - n * DAY);
    }
    case "exactly": return fileDay === day(new Date(value + "T00:00:00Z"));
    case "before": return ms < new Date(value + "T00:00:00Z").getTime();
    case "after": return fileDay > day(new Date(value + "T00:00:00Z")); // excludes current day (parity)
    case "today": return fileDay === day(nowD);
    case "yesterday": return fileDay === day(now - DAY);
    case "this-month": return d.getUTCFullYear() === nowD.getUTCFullYear() && d.getUTCMonth() === nowD.getUTCMonth();
    case "this-year": return d.getUTCFullYear() === nowD.getUTCFullYear();
    default: return false;
  }
}

// ---------- async fields (content, tag, photo, audio) ----------

async function evalAsync(field: RuleField, condition: string, value: string, f: FileInfo, ctx: RuleCtx): Promise<boolean> {
  switch (field) {
    case "content": {
      const text = (await ctx.content?.(f)) ?? "";
      const has = text.toLowerCase().includes(value.toLowerCase());
      return condition === "contains" ? has : condition === "not-contains" ? !has : false;
    }
    case "tag": {
      const tags = (await ctx.tags?.(f)) ?? [];
      const joined = tags.join("\n").toLowerCase();
      return strCond(condition === "regex" ? "regex" : condition, value, joined);
    }
    case "photo": {
      const ex = await ctx.exif?.(f);
      if (!ex) return false;
      const t = String(ex["DateTimeOriginal"] ?? ex["DateTimeCreated"] ?? "");
      const ts = t ? Date.parse(t.replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3")) : NaN;
      switch (condition) {
        case "has-gps": return typeof ex["GPSLatitude"] === "number" && typeof ex["GPSLongitude"] === "number";
        case "no-gps": return !(typeof ex["GPSLatitude"] === "number" && typeof ex["GPSLongitude"] === "number");
        case "taken-before": return !Number.isNaN(ts) && ts < Date.parse(value + "T00:00:00Z");
        case "taken-after": return !Number.isNaN(ts) && ts > Date.parse(value + "T00:00:00Z");
        default: return false;
      }
    }
    case "audio": {
      const ex = (await ctx.exif?.(f)) ?? {};
      const artist = String(ex["Artist"] ?? "").toLowerCase();
      const album = String(ex["Album"] ?? "").toLowerCase();
      if (condition === "artist-is") return artist === value.trim().toLowerCase();
      if (condition === "album-is") return album === value.trim().toLowerCase();
      return false;
    }
    default:
      return false;
  }
}

const ASYNC_FIELDS = new Set<RuleField>(["content", "tag", "photo", "audio"]);

export async function evalRule(rule: Rule, f: FileInfo, ctx: RuleCtx): Promise<boolean> {
  if (!rule.on) return false;
  if (ASYNC_FIELDS.has(rule.field)) return evalAsync(rule.field, rule.condition, rule.value, f, ctx);
  return evalSync(rule.field, rule.condition, rule.value, f, ctx.now ?? Date.now());
}

// ---------- match + destination computation ----------

export interface MatchResult {
  matched: Map<string, { ruleId: string; dest: string }>; // file path -> dest
  unmatched: FileInfo[];
}

/** Sanitize one path segment (illegal chars, length). */
export function sanitizeSegment(s: string): string {
  return s
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 80);
}

/** Expand destination template placeholders (FR-5.5, FR-7.2, FR-7.3). */
export function expandTemplate(tpl: string, f: FileInfo, exif?: Record<string, unknown> | null): string {
  const d = new Date(f.mtime);
  const y = String(d.getUTCFullYear());
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  const taken = String(exif?.["DateTimeOriginal"] ?? "");
  const takenDate = taken ? taken.slice(0, 10).replace(/:/g, "-") : "";
  const takenY = takenDate.slice(0, 4);
  const takenMo = takenDate.slice(5, 7);
  const takenDay = takenDate.slice(8, 10);
  const lat = exif?.["GPSLatitude"], lon = exif?.["GPSLongitude"];
  const place = typeof lat === "number" && typeof lon === "number" ? nearestCity(lat, lon) : null;
  const seg = (s: string) => sanitizeSegment(s);
  return tpl
    .split("/")
    .map((part) =>
      seg(
        part
          .replace(/\{type\}/gi, f.type)
          .replace(/\{ext\}/gi, f.ext || "no-ext")
          .replace(/\{year\}/gi, takenY || y)
          .replace(/\{month\}/gi, takenMo || mo)
          .replace(/\{day\}/gi, takenDay || day)
          .replace(/\{date\}/gi, takenDate || `${y}-${mo}-${day}`)
          .replace(/\{name\}/gi, f.name)
          .replace(/\{artist\}/gi, String(exif?.["Artist"] ?? "unknown-artist"))
          .replace(/\{album\}/gi, String(exif?.["Album"] ?? "unknown-album"))
          .replace(/\{country\}/gi, place?.country ?? "unknown-country")
          .replace(/\{city\}/gi, place?.city ?? "unknown-city")
          .replace(/\{size\}/gi, f.size < 1024 * 1024 ? "small" : f.size < 100 * 1024 * 1024 ? "medium" : "large")
      )
    )
    .filter(Boolean)
    .join("/");
}

export async function matchRules(
  files: FileInfo[],
  config: RulesConfig,
  ctx: RuleCtx = {},
  onProgress?: (done: number, total: number) => void
): Promise<MatchResult> {
  const matched = new Map<string, { ruleId: string; dest: string }>();
  const unmatched: FileInfo[] = [];
  const active = config.rules.filter((r) => r.on);

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (active.length === 0) {
      unmatched.push(f);
    } else if (config.combine === "or") {
      const hit = await (async () => {
        for (const r of active) if (await evalRule(r, f, ctx)) return r;
        return undefined;
      })();
      if (hit) {
        const dest = hit.dest
          ? expandTemplate(hit.dest, f, ctx.exif ? await ctx.exif(f).catch(() => null) : null)
          : config.dirsFromRules
            ? sanitizeSegment(hit.value.split(/[,|]/)[0] ?? "matched")
            : "";
        matched.set(f.path, { ruleId: hit.id, dest });
      } else unmatched.push(f);
    } else {
      const results = await Promise.all(active.map((r) => evalRule(r, f, ctx)));
      if (results.every(Boolean)) {
        const dest = config.dirsFromRules
          ? active.map((r) => sanitizeSegment(r.value.split(/[,|]/)[0] ?? "")).filter(Boolean).join("/")
          : expandTemplate(active[0].dest, f, ctx.exif ? await ctx.exif(f).catch(() => null) : null);
        matched.set(f.path, { ruleId: active[0].id, dest });
      } else unmatched.push(f);
    }
    onProgress?.(i + 1, files.length);
  }
  return { matched, unmatched };
}
