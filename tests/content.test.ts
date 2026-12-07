import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { contentContains, contentGroup, contentText } from "../src/main/extract";
import { matchRules, DEFAULT_RULES, type Rule } from "../src/main/rules";
import type { FileInfo } from "../src/main/types";

let tmp: string;
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function fi(p: string): FileInfo {
  return {
    path: p, dir: path.dirname(p), name: path.basename(p, path.extname(p)),
    ext: path.extname(p).slice(1), type: "text", size: 1,
    mtime: 0, ctime: 0, atime: 0, isDir: false,
  };
}

describe("content rules end-to-end", () => {
  it("matches text content through the rules engine", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-content-"));
    const invoice = path.join(tmp, "inv.txt");
    const photo = path.join(tmp, "note.txt");
    await fs.writeFile(invoice, "Invoice #42\nAmount due: 100 EUR\nTotal due on 2026-01-01\n");
    await fs.writeFile(photo, "just a note about the beach\n");

    const ctx = { content: contentText };
    const rule: Rule = { id: "r", field: "content", condition: "contains", value: "amount due", dest: "Invoices", on: true };
    const res = await matchRules([fi(invoice), fi(photo)], { ...DEFAULT_RULES, rules: [rule] }, ctx);
    expect(res.matched.has(invoice)).toBe(true);
    expect(res.matched.has(photo)).toBe(false);

    expect(await contentContains(fi(invoice), "TOTAL DUE")).toBe(true); // case-insensitive
    expect(await contentContains(fi(photo), "amount due")).toBe(false);
  });

  it("classifies content groups", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-content-"));
    const invoice = path.join(tmp, "a.txt");
    await fs.writeFile(invoice, "INVOICE\nTotal due: 5 EUR\n");
    expect(await contentGroup(fi(invoice))).toBe("Invoices");
  });

  it("unreadable files land in a visible group, not an exception", async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-content-"));
    expect(await contentGroup(fi(path.join(tmp, "missing.txt")))).toBe("Unreadable");
  });
});
