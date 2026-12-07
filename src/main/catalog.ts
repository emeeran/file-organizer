import { promises as fs } from "node:fs";
import path from "node:path";

// Book details from free web catalogs: Open Library (no key) and Google Books (free API key,
// set in Settings). Ported from the user's books-organizer CLI. Only successful answers are
// cached — on disk, under the app's data folder — so a failed lookup is retried next time.

const USER_AGENT = "FileOrganizer/0.2 (ebook genre lookup)";
const OPEN_LIBRARY = "https://openlibrary.org";
const GOOGLE_BOOKS = "https://www.googleapis.com/books/v1/volumes";
const CACHE_DAYS = 90;

/** What a catalog knows about one edition of a book. */
export interface BookRecord {
  title?: string;
  authors: string[];
  publisher?: string;
  subjects: string[];
}

// ---- ISBNs (the CLI's isbn.py) ----

// an optional "ISBN" label, then 10 or 13 digits, possibly separated by hyphens or spaces
const CANDIDATE = /(?:ISBN(?:-1[03])?[:\s]*)?((?:97[89][\s-]?)?(?:\d[\s-]?){9}[\dXx])/gi;

function validIsbn(isbn: string): boolean {
  if (/^97[89]\d{10}$/.test(isbn)) {
    const sum = [...isbn.slice(0, 12)].reduce((n, c, i) => n + Number(c) * (i % 2 ? 3 : 1), 0);
    return (10 - (sum % 10)) % 10 === Number(isbn[12]);
  }
  if (/^\d{9}[\dX]$/.test(isbn)) {
    const sum = [...isbn.slice(0, 9)].reduce((n, c, i) => n + (10 - i) * Number(c), 0);
    return (sum + (isbn[9] === "X" ? 10 : Number(isbn[9]))) % 11 === 0;
  }
  return false;
}

/** Valid ISBNs found in text, the ones labelled "ISBN" first. */
export function findIsbns(text: string): string[] {
  const labelled: string[] = [];
  const bare: string[] = [];
  for (const m of text.matchAll(CANDIDATE)) {
    const isbn = m[1].replace(/[\s-]/g, "").toUpperCase();
    if (!validIsbn(isbn) || labelled.includes(isbn) || bare.includes(isbn)) continue;
    (/^isbn/i.test(m[0]) ? labelled : bare).push(isbn);
  }
  // bare 10-digit hits are noisy (phone numbers pass the checksum by chance): keep bare ISBN-13s only
  return [...labelled, ...bare.filter((isbn) => isbn.length === 13)];
}

// ---- catalogs ----

type Answers = Record<string, { t: number; data: unknown }>;

const text = (s: unknown): string | undefined => (typeof s === "string" && s.trim() ? s.trim() : undefined);
const names = (list: unknown): string[] =>
  Array.isArray(list) ? list.map((e) => text(typeof e === "object" && e ? (e as { name?: unknown }).name : e) ?? "").filter(Boolean) : [];

export class Catalog {
  private answers: Answers | null = null;
  private changed = false;
  private nextRequest: Record<string, number> = {};

  constructor(private cacheFile: string) {}

  /** The edition behind an ISBN, or null when Open Library does not know it. */
  async byIsbn(isbn: string): Promise<BookRecord | null> {
    const data = await this.get(`${OPEN_LIBRARY}/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
    const book = (data as Record<string, { title?: unknown; authors?: unknown; publishers?: unknown; subjects?: unknown }> | null)?.[`ISBN:${isbn}`];
    return book
      ? { title: text(book.title), authors: names(book.authors), publisher: names(book.publishers)[0], subjects: names(book.subjects) }
      : null;
  }

  /** Up to five Open Library books with this title (narrowed by author when known). */
  async search(title: string, author: string | undefined): Promise<BookRecord[]> {
    const query = new URLSearchParams({ title, limit: "5", fields: "title,author_name,subject,publisher" });
    if (author) query.set("author", author);
    const data = await this.get(`${OPEN_LIBRARY}/search.json?${query}`);
    return ((data as { docs?: { title?: unknown; author_name?: unknown; publisher?: unknown; subject?: unknown }[] } | null)?.docs ?? [])
      .map((doc) => ({ title: text(doc.title), authors: names(doc.author_name), publisher: names(doc.publisher)[0], subjects: names(doc.subject) }));
  }

  /** Google Books results for a query such as `isbn:978…` or `intitle:"…" inauthor:"…"`. */
  async google(query: string, key: string): Promise<BookRecord[]> {
    const data = await this.get(`${GOOGLE_BOOKS}?q=${encodeURIComponent(query)}&maxResults=5`, { "x-goog-api-key": key });
    return ((data as { items?: { volumeInfo?: { title?: unknown; authors?: unknown; publisher?: unknown; categories?: unknown } }[] } | null)?.items ?? [])
      .map((item) => ({
        title: text(item.volumeInfo?.title),
        authors: names(item.volumeInfo?.authors),
        publisher: text(item.volumeInfo?.publisher),
        subjects: names(item.volumeInfo?.categories),
      }));
  }

  /** Write new answers to disk. Safe to call when nothing changed. */
  async save(): Promise<void> {
    if (!this.changed) return;
    try {
      await fs.mkdir(path.dirname(this.cacheFile), { recursive: true });
      const tmp = `${this.cacheFile}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.answers));
      await fs.rename(tmp, this.cacheFile);
      this.changed = false;
    } catch { /* a cache that cannot be written only makes the next lookup slower */ }
  }

  /** The cached answer, else one polite GET. Never throws; failures are not cached. */
  private async get(url: string, headers: Record<string, string> = {}): Promise<unknown> {
    await this.load();
    const hit = this.answers![url];
    if (hit && Date.now() - hit.t < CACHE_DAYS * 86_400_000) return hit.data;
    const host = new URL(url).host;
    const start = Math.max(Date.now(), this.nextRequest[host] ?? 0);
    this.nextRequest[host] = start + 250; // at most four requests a second per catalog
    await new Promise((ok) => setTimeout(ok, start - Date.now()));
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, ...headers },
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      this.answers![url] = { t: Date.now(), data };
      this.changed = true;
      return data;
    } catch {
      return null; // offline, blocked or slow: the book stays without details for now
    }
  }

  private async load(): Promise<void> {
    if (this.answers) return;
    try {
      this.answers = JSON.parse(await fs.readFile(this.cacheFile, "utf8")) as Answers;
    } catch {
      this.answers = {};
    }
  }
}
