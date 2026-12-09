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
