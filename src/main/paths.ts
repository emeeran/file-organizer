// Path helpers shared by engines (no imports: safe to use from any module).

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i; // Windows device names

/** Sanitize one path segment: no separators or illegal chars, no leading/trailing dots
 *  (so never "." or ".."), no Windows device names, at most 80 characters. */
export function sanitizeSegment(s: string): string {
  const clean = s
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, "");
  // cut by code point, so an emoji is never split into a lone surrogate
  const cut = Array.from(clean).slice(0, 80).join("").replace(/[.\s]+$/, "");
  return RESERVED.test(cut) ? `${cut}_` : cut;
}

/** Make a file name safe on Windows, macOS and Linux, keeping its extension:
 *  illegal characters and control codes become "-", runs of whitespace one space,
 *  no leading/trailing spaces or trailing dots, no Windows device names, at most
 *  200 characters. A leading dot (hidden file) is kept. Clean names come back unchanged. */
export function sanitizeFileName(name: string): string {
  const s = name
    .replace(/\s+/g, " ") // tabs and newlines are whitespace, not "-"
    .replace(/[/\\:*?"<>|\x00-\x1f]/g, "-")
    .trim()
    .replace(/[.\s]+$/, "");
  const dot = s.lastIndexOf(".");
  const ext = dot > 0 ? s.slice(dot).replace(/\s+/g, "") : "";
  let stem = (dot > 0 ? s.slice(0, dot) : s).replace(/[.\s]+$/, "");
  // cut by code point, so an emoji is never split into a lone surrogate
  stem = Array.from(stem).slice(0, Math.max(1, 200 - Array.from(ext).length)).join("").replace(/[.\s]+$/, "");
  if (!stem.replace(/^\.+/, "")) stem = "file";
  if (RESERVED.test(stem + ext)) stem += "_";
  return stem + ext;
}
