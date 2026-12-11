import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_GENRE, NOT_EBOOK, groupEbooks } from "../src/main/ebook";
import { Catalog } from "../src/main/catalog";
import type { FileInfo } from "../src/main/types";
import { epub, mobi, pdf, zip } from "./ebook-fixtures";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-ebook-"));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function write(name: string, data: Buffer | string): Promise<FileInfo> {
  const file = path.join(tmp, name);
  await fs.writeFile(file, data);
  const st = await fs.stat(file);
  const ext = path.extname(name).slice(1).toLowerCase();
  return {
    path: file, dir: tmp, name: path.basename(name, path.extname(name)), ext,
    type: ext === "txt" ? "text" : ext === "pdf" ? "pdf" : "ebook",
    size: st.size, mtime: st.mtimeMs, ctime: st.ctimeMs, atime: st.atimeMs, isDir: false,
  };
}

const ISBN = "9780132350884"; // Clean Code
const OPEN_LIBRARY = {
  isbn: {
    [`ISBN:${ISBN}`]: {
      title: "Clean Code",
      authors: [{ name: "Robert C. Martin" }],
      publishers: [{ name: "Prentice Hall, Inc." }],
      subjects: [{ name: "Computer software" }, { name: "Java" }],
    },
  },
  search: {
    docs: [
      { title: "Clean Code", author_name: ["Someone Else"], subject: ["Cooking", "Baking", "Recipes"] },
      { title: "The Clean Coder", author_name: ["Robert C. Martin"], subject: ["Computers"] },
      { title: "Clean Code: A Handbook of Agile Software Craftsmanship", author_name: ["Robert C. Martin"], publisher: ["Prentice Hall"], subject: ["Java"] },
    ],
  },
};

/** Stand-in for the network: records every URL and answers like Open Library does. */
function stubCatalog(answer: { isbn: unknown; search: unknown } = OPEN_LIBRARY): string[] {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify(url.includes("/api/books") ? answer.isbn : answer.search), { status: 200 });
  }));
  return calls;
}

const catalog = () => new Catalog(path.join(tmp, "catalog.json"));

describe("groupEbooks", () => {
  it("takes the genre from the subjects stored in the file without asking the catalogs", async () => {
    const calls = stubCatalog();
    const book = await write("book.epub", epub(["Fiction", "Fantasy"]));
    expect(await groupEbooks([book], "genre", catalog(), "", undefined, true)).toEqual({ "Romance & Fantasy": [book] });
    expect(calls).toEqual([]);
  });

  it("reads an ISBN from the file's metadata, its chapter text or its pages, and looks the book up by it", async () => {
    const calls = stubCatalog();
    const books = [
      await write("metadata.epub", epub([], { isbn: ISBN })),
      await write("chapter.epub", epub([], {}, "Copyright 2024. ISBN: 978-0-13-235088-4")),
      await write("pages.pdf", pdf("Clean Code", "", "ISBN 978-0-13-235088-4")),
    ];
    expect(await groupEbooks(books, "genre", catalog(), "", undefined, true)).toEqual({ "Technology & Computing": books });
    // every book was identified by its ISBN; the shared catalog may answer the repeats from memory
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((url) => url === `https://openlibrary.org/api/books?bibkeys=ISBN:${ISBN}&format=json&jscmd=data`)).toBe(true);
    await expect(fs.access(path.join(tmp, "catalog.json"))).resolves.toBeUndefined(); // the answer is kept for next time
  });

  it("matches the title and the author before trusting what a search returns", async () => {
    stubCatalog();
    const book = await write("book.epub", epub([], { title: "Clean Code: A Handbook of Agile Software Craftsmanship", author: "Martin, Robert C." }));
    // "The Clean Coder" is another book, and the other "Clean Code" is by someone else: neither may contribute
    expect(await groupEbooks([book], "genre", catalog(), "", undefined, true)).toEqual({ "Technology & Computing": [book] });
    expect(await groupEbooks([book], "author", catalog(), "", undefined, true)).toEqual({ "Robert C. Martin": [book] });
  });

  it("ignores a catalog record that turns out to be a different book", async () => {
    const calls = stubCatalog({ isbn: { [`ISBN:${ISBN}`]: { title: "Earn2Trade Discount Code BONUS99", subjects: [] } }, search: OPEN_LIBRARY.search });
    const book = await write("book.epub", epub([], { title: "Clean Code", author: "Robert C. Martin", isbn: ISBN }));
    expect(await groupEbooks([book], "genre", catalog(), "", undefined, true)).toEqual({ "Technology & Computing": [book] });
    expect(calls.map((url) => new URL(url).pathname)).toEqual(["/api/books", "/search.json"]); // the ISBN record was not trusted
  });

  it("groups by author and publisher once the book is known", async () => {
    stubCatalog();
    const book = await write("clean-code.epub", epub([], { isbn: ISBN }));
    expect(await groupEbooks([book], "author", catalog(), "", undefined, true)).toEqual({ "Robert C. Martin": [book] });
    expect(await groupEbooks([book], "publisher", catalog(), "", undefined, true)).toEqual({ "Prentice Hall": [book] }); // ", Inc." dropped
  });

  it("groups by format without asking anyone", async () => {
    const calls = stubCatalog();
    const book = await write("book.epub", epub(["Fantasy"]));
    const document = await write("report.pdf", "not really a pdf");
    const notes = await write("notes.txt", "x");
    expect(await groupEbooks([book, document, notes], "ext", catalog(), "", undefined, true)).toEqual({ EPUB: [book], PDF: [document], [NOT_EBOOK]: [notes] });
    expect(calls).toEqual([]);
  });

  it("searches by the title and author in the file name when the file says nothing else", async () => {
    const calls = stubCatalog();
    const book = await write("Clean Code - Robert C. Martin.epub", epub());
    expect(await groupEbooks([book], "genre", catalog(), "", undefined, true)).toEqual({ "Technology & Computing": [book] });
    const url = new URL(calls[0]);
    expect(url.origin + url.pathname).toBe("https://openlibrary.org/search.json");
    expect(url.searchParams.get("title")).toBe("Clean Code");
    expect(url.searchParams.get("author")).toBe("Robert C. Martin");
  });

  it("searches with the main title and a plain author name", async () => {
    const calls = stubCatalog();
    const publisher = await write("book.epub", epub([], { title: "Clean Code: A Handbook of Agile Software Craftsmanship", author: "Martin, Robert C." }));
    const downloaded = await write("Agentic AI for Platform Engineering (Unknown) (z-library.sk, 1lib.sk, z-lib.sk).epub", epub());
    await groupEbooks([publisher, downloaded], "genre", catalog(), "", undefined, true);
    const asked = Object.fromEntries(calls.map((url) => [new URL(url).searchParams.get("title"), new URL(url).searchParams.get("author")]));
    expect(asked).toEqual({
      "Clean Code": "Robert C. Martin",
      "Agentic AI for Platform Engineering": null, // site notes are not part of the title
    });
  });

  it("never sends a PDF's title or author online without an ISBN, and reads MOBI records", async () => {
    const calls = stubCatalog();
    // a PDF's title/author may be personal ("Lease - J. Smith"): no ISBN, no lookup (PRI-2)
    const document = await write("scan.pdf", pdf("Clean Code", "Robert C. Martin"));
    const kindle = await write("novel.azw3", mobi({ 105: "Horror", 100: "Stephen King" }));
    expect(await groupEbooks([document, kindle], "genre", catalog(), "", undefined, true)).toEqual({ [NO_GENRE]: [document], Horror: [kindle] });
    expect(calls).toHaveLength(0);
    expect(await groupEbooks([document], "author", catalog(), "", undefined, true)).toEqual({ "Robert C. Martin": [document] }); // from the PDF itself
  });

  it("keeps an EPUB's own metadata when one chapter is too big to inflate", async () => {
    stubCatalog();
    // no ISBN in the OPF, so chapters are scanned for one; this chapter inflates past the 1 MB cap
    const book = await write("big.epub", epub(["Fantasy"], { title: "Big Book", author: "A. Writer" }, "x".repeat(2 * 1024 * 1024)));
    expect(await groupEbooks([book], "author", catalog(), "")).toEqual({ "A. Writer": [book] });
    expect(await groupEbooks([book], "genre", catalog(), "")).toEqual({ "Romance & Fantasy": [book] });
  });

  it("makes no network request at all unless online lookups are turned on", async () => {
    const calls = stubCatalog();
    const book = await write("clean.epub", epub([], { isbn: "9780306406157", title: "Clean Code" }));
    expect(await groupEbooks([book], "genre", catalog(), "")).toEqual({ [NO_GENRE]: [book] });
    expect(calls).toHaveLength(0);
  });

  it("falls back to Unknown and No genre when the catalogs do not know the book", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const unknown = await write("VRX SRP GST 2.0.epub", epub());
    expect(await groupEbooks([unknown], "author", catalog(), "", undefined, true)).toEqual({ "Unknown author": [unknown] });
    expect(await groupEbooks([unknown], "publisher", catalog(), "", undefined, true)).toEqual({ "Unknown publisher": [unknown] });
    expect(await groupEbooks([unknown], "genre", catalog(), "", undefined, true)).toEqual({ [NO_GENRE]: [unknown] });
  });

  it("reports how far the lookup has got", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    const books = await Promise.all(["a.epub", "b.epub", "c.epub"].map((n) => write(n, epub(["Fantasy"]))));
    const seen: number[][] = [];
    await groupEbooks(books, "genre", catalog(), "", (done, total) => seen.push([done, total]));
    expect(seen.map(([done]) => done).sort()).toEqual([1, 2, 3]); // one report per book, as each finishes
    expect(seen.every(([, total]) => total === 3)).toBe(true);
  });

  it("leaves other files alone and keeps damaged books under No genre", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const notes = await write("notes.txt", "x");
    const broken = await write("broken.epub", epub([], { isbn: ISBN }).subarray(0, 40)); // cut off before the directory
    expect(await groupEbooks([notes, broken], "genre", catalog(), "", undefined, true)).toEqual({ [NOT_EBOOK]: [notes], [NO_GENRE]: [broken] });
  });

  it("still finds the metadata behind a long archive comment", async () => {
    const book = await write("book.epub", zip({
      "META-INF/container.xml": '<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>',
      "content.opf": '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:subject>Fiction</dc:subject><dc:subject>Mystery</dc:subject></metadata></package>',
    }, "x".repeat(5000)));
    expect(await groupEbooks([book], "genre", catalog(), "", undefined, true)).toEqual({ "Mystery & Thrillers": [book] });
  });
});
