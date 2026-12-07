import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog, findIsbns } from "../src/main/catalog";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const OPEN_LIBRARY_ISBN = {
  "ISBN:9780306406157": {
    title: "The Legend of Sleepy Hollow",
    authors: [{ name: "Washington Irving" }],
    publishers: [{ name: "C. S. Van Winkle" }],
    subjects: [{ name: "Fiction" }],
  },
};

let tmp: string;
afterEach(async () => {
  vi.unstubAllGlobals();
  if (tmp) await fs.rm(tmp, { recursive: true, force: true });
});

async function cacheFile(): Promise<string> {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-catalog-"));
  return path.join(tmp, "catalog.json");
}

describe("findIsbns", () => {
  it("checks the checksum and trusts a bare ISBN-13 only", () => {
    expect(findIsbns("ISBN 978-0-306-40615-7")).toEqual(["9780306406157"]);
    expect(findIsbns("isbn:0-306-40615-2")).toEqual(["0306406152"]);
    expect(findIsbns("9780306406157 then 0306406152")).toEqual(["9780306406157"]); // bare 10 digits are too noisy
    expect(findIsbns("ISBN 978-0-306-40615-8")).toEqual([]); // wrong check digit
    expect(findIsbns("no numbers here")).toEqual([]);
  });
});

describe("Catalog", () => {
  it("turns an Open Library record into the book's details", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => json(OPEN_LIBRARY_ISBN));
    vi.stubGlobal("fetch", fetchMock);
    const catalog = new Catalog(await cacheFile());

    expect(await catalog.byIsbn("9780306406157")).toEqual({
      title: "The Legend of Sleepy Hollow",
      authors: ["Washington Irving"],
      publisher: "C. S. Van Winkle",
      subjects: ["Fiction"],
    });
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://openlibrary.org/api/books?bibkeys=ISBN:9780306406157&format=json&jscmd=data");

    fetchMock.mockClear();
    expect(await catalog.byIsbn("9780306406158")).toBeNull(); // not in the catalog
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("searches Open Library by title and author", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ docs: [{ title: "Dune", author_name: ["Frank Herbert"], publisher: ["Chilton Books"], subject: ["Science fiction"] }] }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await new Catalog(await cacheFile()).search("Dune", "Frank Herbert")).toEqual([
      { title: "Dune", authors: ["Frank Herbert"], publisher: "Chilton Books", subjects: ["Science fiction"] },
    ]);
    const asked = new URL(String(fetchMock.mock.calls[0][0]));
    expect(asked.origin + asked.pathname).toBe("https://openlibrary.org/search.json");
    expect([asked.searchParams.get("title"), asked.searchParams.get("author"), asked.searchParams.get("limit")]).toEqual(["Dune", "Frank Herbert", "5"]);
  });

  it("sends the Google key in a header, never in the cached address", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      json({ items: [{ volumeInfo: { title: "Dune", authors: ["Frank Herbert"], publisher: "Chilton Books", categories: ["Fiction"] } }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = await cacheFile();
    const catalog = new Catalog(file);

    expect(await catalog.google('intitle:"Dune" inauthor:"Frank Herbert"', "my-key")).toEqual([
      { title: "Dune", authors: ["Frank Herbert"], publisher: "Chilton Books", subjects: ["Fiction"] },
    ]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent('intitle:"Dune" inauthor:"Frank Herbert"')}&maxResults=5`);
    expect(init.headers).toMatchObject({ "x-goog-api-key": "my-key" });
    await catalog.save();
    expect(await fs.readFile(file, "utf8")).not.toContain("my-key");
  });

  it("keeps answers on disk and asks again for the ones that failed", async () => {
    const fetchMock = vi.fn(async (url: string) =>
      String(url).includes("Lost") ? new Response("", { status: 500 }) : json({ docs: [{ subject: ["Fiction"] }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = await cacheFile();
    const catalog = new Catalog(file);
    expect(await catalog.search("Dune", undefined)).toEqual([{ title: undefined, authors: [], publisher: undefined, subjects: ["Fiction"] }]);
    expect(await catalog.search("Lost Book", undefined)).toEqual([]);
    await catalog.save();

    const offline = vi.fn(async () => {
      throw new Error("offline");
    });
    vi.stubGlobal("fetch", offline);
    const reloaded = new Catalog(file);
    expect((await reloaded.search("Dune", undefined))[0].subjects).toEqual(["Fiction"]); // from the disk cache
    expect(await reloaded.search("Lost Book", undefined)).toEqual([]); // asked again, still unknown
    expect(offline).toHaveBeenCalledTimes(1);
  });
});
