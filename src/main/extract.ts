import { promises as fs } from "node:fs";
import type { FileInfo } from "./types";

// Content extraction for content rules (PRD FR-5 "Content", T2.9).
// Plain text natively; PDF/DOCX via optional deps with graceful degradation.

const HEAD_BYTES = 64 * 1024;
// null text = the file could not be read (encrypted/damaged PDF, missing parser):
// rules treat that as unknown, never as "does not contain"
const cache = new Map<string, { mtime: number; text: string | null }>();

async function extractText(f: FileInfo): Promise<string | null> {
  if (f.ext === "pdf") {
    try {
      // pdf-parse 2.x: new PDFParse({ data }).getText() -> { text }
      const { PDFParse } = await import("pdf-parse");
      const buf = await fs.readFile(f.path);
      const parser = new PDFParse({ data: new Uint8Array(buf) });
      try {
        const out = await parser.getText();
        return (out.text ?? "").slice(0, 256 * 1024);
      } finally {
        await parser.destroy();
      }
    } catch {
      return null;
    }
  }
  if (f.ext === "docx") {
    try {
      const mammoth = await import("mammoth");
      const out = await (mammoth as unknown as { extractRawText: (p: { path: string }) => Promise<{ value: string }> }).extractRawText({ path: f.path });
      return out.value.slice(0, 256 * 1024);
    } catch {
      return null;
    }
  }
  // plain text (and unknown formats): bounded head read
  const fh = await fs.open(f.path, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Cached extracted text (content rules need the raw text, not the class); null = unreadable. */
export async function contentText(f: FileInfo): Promise<string | null> {
  try {
    const st = await fs.stat(f.path);
    const hit = cache.get(f.path);
    if (hit && hit.mtime === st.mtimeMs) return hit.text;
    const text = await extractText(f).catch(() => null);
    cache.set(f.path, { mtime: st.mtimeMs, text });
    return text;
  } catch {
    return null;
  }
}

/** Case-insensitive content search with per-file cache. */
export async function contentContains(f: FileInfo, needle: string): Promise<boolean> {
  if (!needle) return false;
  const text = await contentText(f);
  return text !== null && text.toLowerCase().includes(needle.toLowerCase());
}

/** Group files by detected content class (cheap keyword classifier). */
export async function contentGroup(f: FileInfo): Promise<string> {
  try {
    const text = await contentText(f);
    if (text === null) return "Unreadable";
    const t = text.slice(0, HEAD_BYTES).toLowerCase();
    if (/invoice|amount due|total due/.test(t)) return "Invoices";
    if (/resume|curriculum vitae|work experience/.test(t)) return "Resumes";
    if (/contract|agreement|hereby/.test(t)) return "Contracts";
    if (/meeting|agenda|minutes/.test(t)) return "Notes";
    return f.ext === "pdf" || f.ext === "docx" ? "Documents (other)" : "Text files";
  } catch {
    return "Unreadable";
  }
}
