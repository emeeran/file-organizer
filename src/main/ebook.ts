import { promises as fs } from "node:fs";
import { inflateRawSync } from "node:zlib";
import type { FileInfo } from "./types";
import { Catalog, findIsbns, type BookRecord } from "./catalog";
import { classifyGenres } from "./genres";
import { sanitizeSegment } from "./rules";

// Ebooks (EPUB, MOBI/AZW, PDF) organized by genre, author, publisher or format. A book is
// identified by the ISBN in its metadata, its file name or its first and last pages; without
// one, by its title and author. Its details then come from the file itself and from Open
// Library and — with an API key from Settings — Google Books, which are only trusted when
// their title matches the book's own.
// shortcut: CBZ/FB2/DJVU are not read, and nothing is guessed from the book's text.

export type BookMode = "genre" | "author" | "publisher" | "ext";

export const NO_GENRE = "No genre";
export const NOT_EBOOK = "(not an ebook)"; // "(…"-groups are previewed but never moved

interface Book { subjects: string[]; title?: string; titleGuessed?: boolean; authors: string[]; isbns: string[] }

// ---- embedded metadata ----

const EOCD = 0x06054b50; // end-of-central-directory signature
const ENTRY = 0x02014b50; // central-directory entry signature
const MAX_META = 1 << 20; // an OPF is a few KB: also caps what a hostile archive can make us inflate

interface ZipEntry { method: number; size: number; offset: number }

const readAt = async (fh: fs.FileHandle, position: number, length: number): Promise<Buffer> => {
  const buf = Buffer.alloc(length);
  await fh.read(buf, 0, length, position);
  return buf;
};

/** Position of the end-of-central-directory record: the only signature whose comment length reaches the end. */
function eocdIn(tail: Buffer): number {
  let p = tail.length - 22;
  while (p >= 0 && !(tail.readUInt32LE(p) === EOCD && tail.readUInt16LE(p + 20) === tail.length - p - 22)) p--;
  return p;
}

/** Central directory of a ZIP. Only a few KB at the end of the file are read: an EPUB keeps
 *  most of its bytes in images, and those are slow to pull over a network drive. */
async function zipEntries(fh: fs.FileHandle, size: number): Promise<Map<string, ZipEntry> | null> {
  let tail = await readAt(fh, Math.max(0, size - 4096), Math.min(size, 4096));
  let eocd = eocdIn(tail);
  if (eocd < 0 && size > 4096) {
    // rare: an archive comment longer than the first window hides the record
    tail = await readAt(fh, Math.max(0, size - 65_557), Math.min(size, 65_557));
    eocd = eocdIn(tail);
  }
  if (eocd < 0) return null;
  const dirOffset = tail.readUInt32LE(eocd + 16);
  const dirLength = Math.min(tail.readUInt32LE(eocd + 12), MAX_META);
  const inTail = dirOffset - (size - tail.length);
  const dir = inTail >= 0 ? tail.subarray(inTail, inTail + dirLength) : await readAt(fh, dirOffset, dirLength);
  const entries = new Map<string, ZipEntry>();
  for (let p = 0; p + 46 <= dir.length && dir.readUInt32LE(p) === ENTRY; ) {
    const nameLength = dir.readUInt16LE(p + 28);
    entries.set(dir.toString("utf8", p + 46, p + 46 + nameLength), {
      method: dir.readUInt16LE(p + 10), size: dir.readUInt32LE(p + 20), offset: dir.readUInt32LE(p + 42),
    });
    p += 46 + nameLength + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
  }
  return entries;
}

async function zipText(fh: fs.FileHandle, entry: ZipEntry | undefined): Promise<string | null> {
  if (!entry || entry.size > MAX_META) return null;
  // one read for the local header and its data: the header's own name/extra lengths say where the data starts
  const buf = await readAt(fh, entry.offset, 30 + entry.size + 1024);
  const start = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
  if (start + entry.size > buf.length) return null;
  const data = buf.subarray(start, start + entry.size);
  try {
    return (entry.method === 8 ? inflateRawSync(data, { maxOutputLength: MAX_META }) : data).toString("utf8");
  } catch {
    return null; // inflates past the cap (one huge chapter) or corrupt: skip this entry, keep the rest
  }
}

const unescapeXml = (s: string): string =>
  s
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (_m, n: string) =>
      String.fromCodePoint(n[0] === "x" || n[0] === "X" ? parseInt(n.slice(1), 16) : parseInt(n, 10)))
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");

/** Text of every <tag> element in an XML string. */
const tags = (xml: string, tag: string): string[] =>
  [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "g"))]
    .map((m) => unescapeXml(m[1]).trim())
    .filter(Boolean);

/** A link in the OPF, resolved to the name of its ZIP entry ("../Text/a%20b.xhtml"). */
function zipPath(opfPath: string, href: string): string {
  const parts: string[] = [];
  for (const part of `${opfPath.slice(0, opfPath.lastIndexOf("/") + 1)}${unescapeXml(href)}`.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") {
      try {
        parts.push(decodeURIComponent(part));
      } catch {
        parts.push(part);
      }
    }
  }
  return parts.join("/");
}

async function epubBook(fh: fs.FileHandle, size: number): Promise<Book> {
  const entries = await zipEntries(fh, size);
  const container = entries ? await zipText(fh, entries.get("META-INF/container.xml")) : null;
  const opfPath = /full-path\s*=\s*["']([^"']+)["']/.exec(container ?? "")?.[1] ?? "";
  const opf = entries ? await zipText(fh, entries.get(opfPath)) : null;
  const identifiers = [
    ...tags(opf ?? "", "dc:identifier").map((id) => id.replace(/^urn:isbn:/i, "ISBN ")),
    ...[...(opf ?? "").matchAll(/<meta\s+name="calibre:isbn"\s+content="([^"]*)"/g)].map((m) => `ISBN ${m[1]}`),
  ];
  let isbns = findIsbns(identifiers.join("\n"));
  if (!isbns.length && entries && opf) {
    // the copyright page with the ISBN is one of the first chapters, or one of the last
    const items = new Map([...opf.matchAll(/<item\b([^>]*)>/g)].map((m) => [/\bid="([^"]+)"/.exec(m[1])?.[1], /\bhref="([^"]+)"/.exec(m[1])?.[1]]));
    const spine = [...opf.matchAll(/<itemref\b[^>]*\bidref="([^"]+)"/g)].map((m) => m[1]);
    const text: string[] = [];
    for (const id of new Set([...spine.slice(0, 8), ...spine.slice(-2)])) {
      const html = await zipText(fh, entries.get(zipPath(opfPath, items.get(id) ?? "")));
      if (html) text.push(html.replace(/<[^>]+>/g, " "));
    }
    isbns = findIsbns(text.join("\n"));
  }
  return {
    subjects: tags(opf ?? "", "dc:subject"),
    title: tags(opf ?? "", "dc:title")[0],
    authors: tags(opf ?? "", "dc:creator"),
    isbns,
  };
}

/** EXTH records of a MOBI/AZW by record type (100 author, 104 ISBN, 105 subject, 503 title):
 *  PDB header → first record → MOBI header → EXTH. Empty when the file has none. */
async function mobiRecords(fh: fs.FileHandle): Promise<Map<number, string[]>> {
  const records = new Map<number, string[]>();
  for (const bytes of [32 * 1024, 256 * 1024]) {
    const buf = await readAt(fh, 0, bytes);
    if (buf.toString("latin1", 60, 68) !== "BOOKMOBI") return records;
    const first = buf.readUInt32BE(78);
    if (first + 0x84 > buf.length || !(buf.readUInt32BE(first + 0x80) & 0x40)) return records; // 0x40 = has EXTH
    const exth = first + 16 + buf.readUInt32BE(first + 20);
    if (buf.toString("latin1", exth, exth + 4) !== "EXTH") return records;
    records.clear();
    let p = exth + 12;
    let complete = true;
    for (let i = 0; i < buf.readUInt32BE(exth + 8); i++) {
      const len = p + 8 <= buf.length ? buf.readUInt32BE(p + 4) : 0;
      if (len < 8 || p + len > buf.length) {
        complete = false; // the records run past what was read: read more and start over
        break;
      }
      const type = buf.readUInt32BE(p);
      records.set(type, [...(records.get(type) ?? []), buf.toString("utf8", p + 8, p + len)]);
      p += len;
    }
    if (complete) return records;
  }
  return new Map();
}

function mobiBook(records: Map<number, string[]>): Book {
  return {
    subjects: records.get(105) ?? [],
    title: records.get(503)?.[0],
    authors: records.get(100) ?? [],
    isbns: findIsbns((records.get(104) ?? []).map((isbn) => `ISBN ${isbn}`).join("\n")),
  };
}

async function pdfBook(f: FileInfo): Promise<Book> {
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: new Uint8Array(await fs.readFile(f.path)) });
  try {
    const { info, metadata } = (await parser.getInfo()) as { info?: Record<string, unknown>; metadata?: { getRaw?: () => string } };
    const text = (s: unknown) => (typeof s === "string" ? s.trim() : "");
    const isbns = findIsbns(`${Object.values(info ?? {}).join(" ")} ${metadata?.getRaw?.() ?? ""}`);
    // the ISBN is usually printed on the copyright page, sometimes only on the back cover
    let printed = "";
    if (!isbns.length) {
      try {
        printed = (await parser.getText({ first: 15 })).text + (await parser.getText({ last: 3 })).text;
      } catch { /* unreadable pages: the metadata is all there is */}
    }
    return {
      subjects: [],
      title: text(info?.Title) || undefined,
      authors: text(info?.Author).split(/\s*[;&]\s*|\s+and\s+/i).filter(Boolean),
      isbns: isbns.length ? isbns : findIsbns(printed),
    };
  } finally {
    await parser.destroy();
  }
}

const PERSON = /^([A-Z][\w'’.()-]*)(\s+[A-Z][\w'’.()-]*)+$/; // "Ken Kousen", "Fiona M. Lewis"

/** "Title - Author" or "Author - Title" file names: what to search for when the file has no title. */
function fromFilename(stem: string): { title: string; author?: string } {
  // download-site notes such as "(z-library.sk, 1lib.sk, z-lib.sk)" or "(Unknown)" are not part of a title
  const cleaned = stem.replace(/\([^()]*(?:z-?lib|1lib|libgen|\.sk\b|unknown)[^()]*\)/gi, "").replace(/_/g, " ").trim();
  const parts = cleaned.split(/\s+-\s+/).map((s) => s.trim()).filter(Boolean);
  const isAuthor = (s: string) => !/unknown|anonymous/i.test(s) && PERSON.test(s.replace(/-/g, " "));
  if (parts.length > 1) {
    if (isAuthor(parts[parts.length - 1])) return { title: parts.slice(0, -1).join(" - "), author: parts[parts.length - 1] };
    if (isAuthor(parts[0])) return { title: parts.slice(1).join(" - "), author: parts[0] };
  }
  return { title: cleaned };
}

// PDFs are parsed one at a time: a scanned book can be hundreds of megabytes
let pdfTurn: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(job: () => Promise<T>): Promise<T> => {
  const run = pdfTurn.then(job);
  pdfTurn = run.catch(() => {});
  return run;
};

// "untitled", "Microsoft Word - …", "cover", a bare number: PDF titles that are not really titles
const JUNK_TITLE = /^(untitled|unknown|document\d*|microsoft word|title|book|cover|\d+)\b|\.(docx?|indd|qxd|pdf|tex)$/i;

/** What the file itself says about the book. Never throws. */
async function readBook(f: FileInfo): Promise<Book> {
  const book: Book = { subjects: [], authors: [], isbns: [] };
  try {
    if (f.ext === "pdf") {
      Object.assign(book, await oneAtATime(() => pdfBook(f)));
    } else {
      const fh = await fs.open(f.path, "r");
      try {
        Object.assign(book, f.ext === "epub" ? await epubBook(fh, f.size) : mobiBook(await mobiRecords(fh)));
      } finally {
        await fh.close();
      }
    }
  } catch { /* unreadable: the file name is all there is */}
  if (book.title && (book.title.trim().length < 2 || JUNK_TITLE.test(book.title.trim()))) delete book.title;
  const guessed = fromFilename(f.name);
  if (!book.title) {
    book.title = guessed.title;
    book.titleGuessed = true; // a file name is for searching, not proof that a catalog record is the same book
  }
  if (!book.authors.length && guessed.author) book.authors.push(guessed.author);
  for (const isbn of findIsbns(`ISBN ${f.name.replace(/_/g, " ")}`)) {
    if (!book.isbns.includes(isbn)) book.isbns.push(isbn);
  }
  return book;
}

// ---- details ----

/** "Last, First" → "First Last", without "(editor)" notes: the form catalogs and folders use. */
function firstName(name: string): string {
  const plain = name.replace(/\s*\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
  const parts = /^(.+?),\s*(.+)$/.exec(plain);
  return parts && parts[2].split(" ").length <= 3 ? `${parts[2]} ${parts[1]}` : plain;
}

const surname = (name: string): string =>
  (name.includes(",") ? name.split(",")[0] : name.trim().split(" ").pop() ?? "")
    .normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}]/gu, "");

/** The title without its subtitle ("Clean Code: A Handbook…" → "Clean Code"). */
const mainTitle = (title: string): string => title.split(/:|\s+[-–—]\s+|\s+\(/)[0].trim() || title;

/** …reduced to the words that matter, so the titles of two editions can be compared. */
const titleKey = (title: string): string =>
  mainTitle(title).normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/^(?:the|an|a)\s+/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const resolved = new Map<string, { mtime: number; withKey: boolean; online: boolean; details: BookRecord }>();

/** The one detail the chosen grouping needs: asking the catalogs for more would only slow it down. */
type Need = "subjects" | "authors" | "publisher";

const satisfies = (details: BookRecord, need: Need): boolean =>
  need === "subjects" ? classifyGenres(details.subjects) !== null
    : need === "authors" ? details.authors.length > 0
      : !!details.publisher;

/** Everything known about a book: its own metadata, completed from the catalogs. */
async function resolveBook(f: FileInfo, catalog: Catalog, googleKey: string, need: Need, online: boolean): Promise<BookRecord> {
  const hit = resolved.get(f.path);
  if (hit && hit.mtime === f.mtime && hit.withKey === !!googleKey && hit.online === online && satisfies(hit.details, need)) return hit.details;
  const details: BookRecord = { authors: [], subjects: [] };
  try {
    const book = await readBook(f);
    details.title = book.title;
    details.authors.push(...book.authors);
    details.subjects.push(...book.subjects);
    // each catalog is asked only while what this grouping needs is still missing.
    // Online lookups are opt-in (PRI-2), and a PDF is only looked up when it carries an
    // ISBN: a personal PDF's name or title ("Lease - J. Smith") must never leave the machine.
    const mayAsk = online && (f.type !== "pdf" || book.isbns.length > 0);
    const complete = () => !mayAsk || satisfies(details, need);
    const knownTitle = book.title && !book.titleGuessed ? book.title : undefined;
    const take = (records: (BookRecord | null)[]) => {
      // another book with a similar name is of no use: keep title matches, and prefer a matching author
      const byTitle = records.filter((r): r is BookRecord => !!r && (!knownTitle || !r.title || titleKey(knownTitle) === titleKey(r.title)));
      const byAuthor = book.authors.length
        ? byTitle.filter((r) => r.authors.some((a) => book.authors.some((b) => surname(a) === surname(b))))
        : [];
      for (const r of byAuthor.length ? byAuthor : byTitle) {
        details.title ??= r.title;
        details.publisher ??= r.publisher;
        for (const a of r.authors) if (!details.authors.includes(a)) details.authors.push(a);
        for (const s of r.subjects) if (!details.subjects.includes(s)) details.subjects.push(s);
      }
    };
    const isbns = mayAsk ? book.isbns.slice(0, 2) : [];
    for (const isbn of isbns) {
      take([await catalog.byIsbn(isbn)]);
      if (complete()) break;
    }
    if (!complete() && googleKey && isbns.length) take(await catalog.google(`isbn:${isbns[0]}`, googleKey));
    if (!complete() && book.title && f.type !== "pdf") {
      const author = firstName(book.authors[0] ?? "");
      const title = mainTitle(book.title);
      take(await catalog.search(title, author || undefined));
      if (!complete() && googleKey) {
        take(await catalog.google(`intitle:"${title}"${author ? ` inauthor:"${author}"` : ""}`, googleKey));
      }
    }
  } catch { /* not an ebook, or damaged */}
  resolved.set(f.path, { mtime: f.mtime, withKey: !!googleKey, online, details });
  return details;
}

function authorName(name: string | undefined): string {
  return (name && sanitizeSegment(firstName(name))) || "Unknown author";
}

function publisherName(publisher: string | undefined): string {
  // "O'Reilly Media, Inc." and "O'Reilly Media" are the same publisher
  const plain = (publisher ?? "").replace(/[.,;:\s]+$/, "").replace(/[.,\s]+(?:inc|llc|ltd|limited|gmbh|plc|ag|bv|nv)\.?$/i, "");
  return sanitizeSegment(plain) || "Unknown publisher";
}

/** Group files by a book detail; everything that is not an ebook or a PDF is listed but never moved. */
export async function groupEbooks(
  files: FileInfo[], by: BookMode, catalog: Catalog, googleKey: string,
  onProgress?: (done: number, total: number) => void, online = false
): Promise<Record<string, FileInfo[]>> {
  const need: Need | null = by === "genre" ? "subjects" : by === "author" ? "authors" : by === "publisher" ? "publisher" : null;
  const keyOf = async (f: FileInfo): Promise<string> => {
    if (f.type !== "ebook" && f.type !== "pdf") return NOT_EBOOK;
    if (!need) return f.ext.toUpperCase() || "no extension";
    const details = await resolveBook(f, catalog, googleKey, need, online);
    if (by === "genre") return classifyGenres(details.subjects) ?? NO_GENRE;
    if (by === "author") return authorName(details.authors[0]);
    return publisherName(details.publisher);
  };
  const keys: string[] = [];
  let done = 0;
  try {
    for (let i = 0; i < files.length; i += 8) {
      // a handful at a time: catalog lookups and reads on network drives are slow
      keys.push(...(await Promise.all(files.slice(i, i + 8).map(async (f) => {
        const key = await keyOf(f);
        if (need) onProgress?.(++done, files.length);
        return key;
      }))));
    }
  } finally {
    await catalog.save();
  }
  const groups: Record<string, FileInfo[]> = {};
  files.forEach((f, i) => (groups[keys[i]] ??= []).push(f));
  return groups;
}
