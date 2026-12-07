// OCR helper: tesseract TSV → words with boxes, plus text lookup for click targets.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

export function words(bmpPath) {
  const base = join(tmpdir(), `fo-ocr-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  execFileSync("tesseract", [bmpPath, base, "-l", "eng", "--psm", "11", "tsv"], { stdio: ["ignore", "ignore", "ignore"] });
  const tsv = readFileSync(base + ".tsv", "utf8");
  rmSync(base + ".tsv", { force: true });
  const out = [];
  for (const line of tsv.split("\n").slice(1)) {
    const c = line.split("\t");
    if (c.length < 12) continue;
    const text = c[11].trim();
    const conf = parseFloat(c[10]);
    // 25 (not 40): short words like "By"/"a" often score low but are needed for phrases
    if (!text || conf < 25) continue;
    out.push({ text, x: +c[6], y: +c[7], w: +c[8], h: +c[9] });
  }
  return out;
}

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

// Find a phrase → its bounding box. Words are grouped into lines (y within 6px) and
// sorted by x, so phrases match even when tesseract interleaves adjacent UI panes.
export function findPhrase(ws, phrase, { box } = {}) {
  const want = phrase.toLowerCase().split(/\s+/).map(norm).filter(Boolean);
  if (!want.length) return null;
  const lines = [];
  for (const w of [...ws].sort((a, b) => a.y - b.y)) {
    const line = lines.find((l) => Math.abs(l.y - w.y) <= 6 && Math.abs(l.y + l.h - w.y - w.h) <= 8);
    if (line) line.words.push(w);
    else lines.push({ y: w.y, h: w.h, words: [w] });
  }
  for (const l of lines) {
    l.words.sort((a, b) => a.x - b.x);
    const toks = l.words.filter((w) => norm(w.text)); // punctuation-only tokens cannot anchor a phrase
    for (let i = 0; i + want.length <= toks.length; i++) {
      const seq = toks.slice(i, i + want.length);
      if (seq.some((w, j) => norm(w.text) !== want[j])) continue;
      if (box && !seq.every((w) => w.x >= box[0] && w.x + w.w <= box[2] && w.y >= box[1] && w.y + w.h <= box[3])) continue;
      const x0 = Math.min(...seq.map((w) => w.x)), x1 = Math.max(...seq.map((w) => w.x + w.w));
      const y0 = Math.min(...seq.map((w) => w.y)), y1 = Math.max(...seq.map((w) => w.y + w.h));
      return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
  }
  return null;
}

export const center = (r) => [r.x + (r.w >> 1), r.y + (r.h >> 1)];
export const allText = (ws) => ws.map((w) => w.text).join(" ");
