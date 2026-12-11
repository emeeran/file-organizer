import { describe, expect, it } from "vitest";
import {
  DEFAULT_RULES, dateCond, evalRule, evalSync, expandTemplate, matchRules,
  parseSize, sanitizeSegment, type Rule, type RuleCtx,
} from "../src/main/rules";
import type { FileInfo } from "../src/main/types";

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0); // 2026-06-15T12:00Z

function file(partial: Partial<FileInfo>): FileInfo {
  return {
    path: "/x/" + (partial.name ?? "a") + (partial.ext ? "." + partial.ext : ""),
    dir: "/x", name: "a", ext: "", type: "other", size: 10,
    mtime: NOW - 86400_000, ctime: NOW - 86400_000, atime: NOW - 86400_000, isDir: false,
    ...partial,
  };
}

function rule(partial: Partial<Rule>): Rule {
  return { id: "r1", field: "name", condition: "contains", value: "x", dest: "D", on: true, ...partial };
}

describe("value parsing", () => {
  it("parses human sizes", () => {
    expect(parseSize("10 MB")).toBe(10 * 1024 ** 2);
    expect(parseSize("1.5 GB")).toBe(1.5 * 1024 ** 3);
    expect(parseSize("500 B")).toBe(500);
    expect(parseSize("junk")).toBeNaN();
  });
  it("sanitizes segments", () => {
    expect(sanitizeSegment('a/b\\c:d*e?f"g<h>i|j')).toBe("a-b-c-d-e-f-g-h-i-j");
    expect(sanitizeSegment("  .hidden. ")).toBe("hidden");
    expect(sanitizeSegment("x".repeat(200)).length).toBe(80);
  });
});

describe("sync conditions", () => {
  it("name conditions", () => {
    const f = file({ name: "Invoice 2026 Final" });
    expect(evalSync("name", "contains", "invoice", f, NOW)).toBe(true);
    expect(evalSync("name", "starts", "invoice", f, NOW)).toBe(true);
    expect(evalSync("name", "ends", "final", f, NOW)).toBe(true);
    expect(evalSync("name", "is", "invoice 2026 final", f, NOW)).toBe(true);
    expect(evalSync("name", "not-contains", "draft", f, NOW)).toBe(true);
    expect(evalSync("name", "regex", "202\\d", f, NOW)).toBe(true);
    expect(evalSync("name", "contains", "draft", f, NOW)).toBe(false);
  });
  it("comma lists", () => {
    const f = file({ ext: "jpg", type: "photo" });
    expect(evalSync("ext", "is", "png, jpg", f, NOW)).toBe(true);
    expect(evalSync("ext", "is-not", "png, jpg", f, NOW)).toBe(false);
    expect(evalSync("type", "is", "photo", f, NOW)).toBe(true);
    expect(evalSync("type", "is-not", "video", f, NOW)).toBe(true);
  });
  it("size conditions", () => {
    const f = file({ size: 5 * 1024 * 1024 });
    expect(evalSync("size", "gt", "1 MB", f, NOW)).toBe(true);
    expect(evalSync("size", "lt", "1 MB", f, NOW)).toBe(false);
    expect(evalSync("size", "equals", "5 MB", f, NOW)).toBe(true);
    expect(evalSync("size", "not-equals", "5 MB", f, NOW)).toBe(false);
  });
  it("path conditions", () => {
    const f = file({});
    expect(evalSync("path", "contains", "/x", f, NOW)).toBe(true);
    expect(evalSync("path", "starts", "/x", f, NOW)).toBe(true);
  });
  it("date conditions", () => {
    const recent = file({ mtime: NOW - 2 * 86400_000 });
    const old = file({ mtime: Date.UTC(2019, 0, 1) });
    expect(dateCond("last-days", "7", recent.mtime, NOW)).toBe(true);
    expect(dateCond("last-days", "7", old.mtime, NOW)).toBe(false);
    expect(dateCond("before", "2020-01-01", old.mtime, NOW)).toBe(true);
    expect(dateCond("after", "2020-01-01", old.mtime, NOW)).toBe(false);
    expect(dateCond("this-year", "", recent.mtime, NOW)).toBe(true);
    expect(dateCond("this-year", "", old.mtime, NOW)).toBe(false);
    expect(dateCond("today", "", NOW - 1000, NOW)).toBe(true);
    expect(dateCond("yesterday", "", NOW - 86400_000, NOW)).toBe(true);
  });
});

describe("async conditions", () => {
  it("content contains", async () => {
    const ctx: RuleCtx = { content: async () => "Quarterly report inside" };
    const r = rule({ field: "content", condition: "contains", value: "report" });
    expect(await evalRule(r, file({}), ctx)).toBe(true);
    const r2 = rule({ field: "content", condition: "not-contains", value: "secret" });
    expect(await evalRule(r2, file({}), ctx)).toBe(true);
  });
  it("tag conditions", async () => {
    const ctx: RuleCtx = { tags: async () => ["vacation", "beach"] };
    expect(await evalRule(rule({ field: "tag", condition: "contains", value: "beach" }), file({}), ctx)).toBe(true);
    expect(await evalRule(rule({ field: "tag", condition: "not-contains", value: "work" }), file({}), ctx)).toBe(true);
  });
  it("photo exif conditions", async () => {
    const ctx: RuleCtx = { exif: async () => ({ GPSLatitude: 52.5, GPSLongitude: 13.4, DateTimeOriginal: "2021:07:04 10:00:00" }) };
    expect(await evalRule(rule({ field: "photo", condition: "has-gps" }), file({}), ctx)).toBe(true);
    expect(await evalRule(rule({ field: "photo", condition: "no-gps" }), file({}), ctx)).toBe(false);
    expect(await evalRule(rule({ field: "photo", condition: "taken-after", value: "2020-01-01" }), file({}), ctx)).toBe(true);
    expect(await evalRule(rule({ field: "photo", condition: "taken-before", value: "2020-01-01" }), file({}), ctx)).toBe(false);
  });
  it("audio tag conditions", async () => {
    const ctx: RuleCtx = { exif: async () => ({ Artist: "Daft Punk", Album: "Discovery" }) };
    expect(await evalRule(rule({ field: "audio", condition: "artist-is", value: "daft punk" }), file({}), ctx)).toBe(true);
    expect(await evalRule(rule({ field: "audio", condition: "album-is", value: "nope" }), file({}), ctx)).toBe(false);
  });
});

describe("matching + destinations", () => {
  it("OR: first match wins", async () => {
    const cfg = { ...DEFAULT_RULES, combine: "or" as const, rules: [
      rule({ id: "a", field: "ext", condition: "is", value: "jpg", dest: "Photos" }),
      rule({ id: "b", field: "name", condition: "contains", value: "a", dest: "A" }),
    ] };
    const res = await matchRules([file({ ext: "jpg", name: "a" })], cfg);
    expect(res.matched.get("/x/a.jpg")).toEqual({ ruleId: "a", dest: "Photos" });
  });
  it("AND requires all rules", async () => {
    const cfg = { ...DEFAULT_RULES, combine: "and" as const, rules: [
      rule({ id: "a", field: "ext", condition: "is", value: "jpg" }),
      rule({ id: "b", field: "size", condition: "gt", value: "1 KB" }),
    ] };
    const res = await matchRules([file({ ext: "jpg", size: 5000 }), file({ ext: "png", size: 5000 })], cfg);
    expect(res.matched.has("/x/a.jpg")).toBe(true);
    expect(res.unmatched).toHaveLength(1);
  });
  it("dirs-from-rules uses matched value", async () => {
    const cfg = { ...DEFAULT_RULES, combine: "or" as const, dirsFromRules: true, rules: [
      rule({ id: "a", field: "name", condition: "contains", value: "Invoice", dest: "" }),
    ] };
    const res = await matchRules([file({ name: "Invoice March" })], cfg);
    expect(res.matched.get("/x/Invoice March")?.dest).toBe("Invoice"); // user casing preserved
  });
  it("disabled rules are ignored", async () => {
    const cfg = { ...DEFAULT_RULES, rules: [rule({ on: false, field: "name", condition: "contains", value: "a" })] };
    const res = await matchRules([file({})], cfg);
    expect(res.matched.size).toBe(0);
    expect(res.unmatched).toHaveLength(1);
  });
});

describe("templates", () => {
  it("expands date placeholders from mtime", () => {
    const f = file({ name: "photo", ext: "jpg", type: "photo", mtime: Date.UTC(2024, 2, 5) });
    expect(expandTemplate("Photos/{year}/{month}", f)).toBe("Photos/2024/03");
    expect(expandTemplate("{type}/{ext}", f)).toBe("photo/jpg");
    expect(expandTemplate("{date}", f)).toBe("2024-03-05");
  });
  it("expands exif placeholders", () => {
    const f = file({ name: "song", ext: "mp3" });
    expect(expandTemplate("{artist}/{album}", f, { Artist: "A B", Album: "C D" })).toBe("A B/C D");
  });
  it("takes every date part and the place from EXIF", () => {
    const f = file({ name: "img", ext: "jpg", mtime: Date.UTC(2021, 6, 4) });
    const exif = { DateTimeOriginal: "2019:12:31 23:59:59", GPSLatitude: 48.86, GPSLongitude: 2.35 };
    expect(expandTemplate("{year}/{month}/{day}", f, exif)).toBe("2019/12/31");
    expect(expandTemplate("{country}/{city}", f, exif)).toBe("France/Paris");
    expect(expandTemplate("{year}/{month}/{day}", f)).toBe("2021/07/04");
    expect(expandTemplate("{country}/{city}", f)).toBe("unknown-country/unknown-city");
  });
  it("sanitizes every segment", () => {
    const f = file({ name: "weird:name", mtime: Date.UTC(2024, 0, 1) });
    expect(expandTemplate("{name}", f)).toBe("weird-name");
  });
});
