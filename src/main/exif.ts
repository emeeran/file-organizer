import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import exifr from "exifr";
import type { FileInfo } from "./types";
import { sanitizeSegment } from "./paths";

// Photo/video metadata is parsed natively (exifr for images, a small ISO-BMFF
// reader for MP4/MOV); exiftool is an optional fallback for formats the native
// parsers can't read and for audio tags. Mirrors src-tauri/src/exif.rs: both
// paths produce the same normalized shape —
//   DateTimeOriginal "YYYY:MM:DD HH:MM:SS" (local wall-clock time of capture),
//   GPSLatitude / GPSLongitude signed decimal degrees, Make, Model, Artist, Album.

export interface ExifData {
  DateTimeOriginal?: string;
  GPSLatitude?: number;
  GPSLongitude?: number;
  Make?: string;
  Model?: string;
  Artist?: string;
  Album?: string;
  [k: string]: unknown;
}

const IMAGE_EXTS = new Set([
  "jpg", "jpeg", "jpe", "heic", "heif", "avif", "tif", "tiff", "png", "webp",
  "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf",
]);
const VIDEO_EXTS = new Set(["mov", "mp4", "m4v", "3gp"]);

let cachedBin: string | undefined;

export async function exiftoolPath(appRoot: string): Promise<string> {
  if (cachedBin !== undefined) return cachedBin;
  const bin = process.platform === "win32" ? "exiftool.exe" : "exiftool";
  const dir = process.platform === "win32" ? "win" : "pl";
  const bundled = path.join(appRoot, "resources", "exiftool", dir, bin);
  try {
    await fs.access(bundled);
    cachedBin = bundled;
  } catch {
    cachedBin = bin; // hope it is on PATH; execFile fails gracefully per call
  }
  return cachedBin;
}

const exifCache = new Map<string, { mtime: number; data: ExifData | null }>();

export async function readExif(appRoot: string, f: FileInfo): Promise<ExifData | null> {
  if (f.isDir) return null;
  try {
    const st = await fs.stat(f.path);
    const hit = exifCache.get(f.path);
    if (hit && hit.mtime === st.mtimeMs) return hit.data;
    const data = await readUncached(appRoot, f, st.size);
    exifCache.set(f.path, { mtime: st.mtimeMs, data });
    return data;
  } catch {
    return null;
  }
}

async function readUncached(appRoot: string, f: FileInfo, size: number): Promise<ExifData | null> {
  const native = await readNative(f.path, f.ext, size);
  if (native && hasDateOrGps(native)) return native;
  // native parse failed or found nothing useful: exiftool may read more (XMP, odd RAWs)
  const tool = await readExiftool(appRoot, f.path);
  if (tool && (!native || hasDateOrGps(tool))) return tool;
  return native;
}

function hasDateOrGps(v: ExifData): boolean {
  return v.DateTimeOriginal !== undefined || v.GPSLatitude !== undefined;
}

/** Native read: EXIF for images, container metadata for video. `null` when
 *  the file can't be parsed at all. */
export async function readNative(file: string, ext: string, size?: number): Promise<ExifData | null> {
  try {
    if (IMAGE_EXTS.has(ext)) return await readImage(file, size ?? (await fs.stat(file)).size);
    if (VIDEO_EXTS.has(ext)) return await readVideo(file);
  } catch { /* unparseable → null */ }
  return null;
}

const IMAGE_HEAD = 1024 * 1024; // EXIF sits near the start of JPEG/HEIC/TIFF
const IMAGE_FULL_MAX = 64 * 1024 * 1024;
const EXIFR_PICK = [
  "DateTimeOriginal", "CreateDate", "Make", "Model",
  "GPSLatitude", "GPSLatitudeRef", "GPSLongitude", "GPSLongitudeRef",
];

async function readImage(file: string, size: number): Promise<ExifData | null> {
  // exifr's own file reader breaks on current Node (FileHandle GC error), so
  // hand it bytes: the head first, the whole file only if the head had nothing.
  let raw = await parseImageBytes(await readHead(file, IMAGE_HEAD));
  if (!raw && size > IMAGE_HEAD && size <= IMAGE_FULL_MAX) raw = await parseImageBytes(await fs.readFile(file));
  if (!raw) return null;
  const out: ExifData = {};
  const date = [raw.DateTimeOriginal, raw.CreateDate].find((d) => typeof d === "string" && d);
  if (date) out.DateTimeOriginal = date as string;
  if (typeof raw.latitude === "number" && typeof raw.longitude === "number") {
    out.GPSLatitude = raw.latitude;
    out.GPSLongitude = raw.longitude;
  }
  for (const k of ["Make", "Model"] as const) {
    const v = cleanText(raw[k]);
    if (v) out[k] = v;
  }
  return normalize(out);
}

async function parseImageBytes(buf: Buffer): Promise<Record<string, unknown> | null> {
  try {
    const r = await exifr.parse(buf, { pick: EXIFR_PICK, reviveValues: false });
    return r && typeof r === "object" && Object.keys(r).length ? (r as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readHead(file: string, n: number): Promise<Buffer> {
  const fh = await fs.open(file, "r");
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

function cleanText(v: unknown): string {
  return typeof v === "string" ? v.replace(/^[\s\0]+|[\s\0]+$/g, "") : "";
}

// ---------- MP4 / MOV (ISO-BMFF) ----------

const MOOV_MAX = 32 * 1024 * 1024;
const QT_EPOCH_MS = Date.UTC(1904, 0, 1);

interface Box { type: string; start: number; end: number } // body range

function* boxes(buf: Buffer, start = 0, end = buf.length): Generator<Box> {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      if (p + 16 > end) return;
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) size = end - p;
    if (size < header || p + size > end) return;
    yield { type, start: p + header, end: p + size };
    p += size;
  }
}

function child(buf: Buffer, parent: Box, type: string): Box | undefined {
  for (const b of boxes(buf, parent.start, parent.end)) if (b.type === type) return b;
  return undefined;
}

/** Find the top-level moov box by seeking over the (possibly huge) mdat. */
async function readMoov(file: string): Promise<Buffer | null> {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const hdr = Buffer.alloc(16);
    let p = 0;
    while (p + 8 <= size) {
      await fh.read(hdr, 0, 16, p);
      let len = hdr.readUInt32BE(0);
      let header = 8;
      if (len === 1) { len = Number(hdr.readBigUInt64BE(8)); header = 16; }
      else if (len === 0) len = size - p;
      if (len < header) return null;
      if (hdr.toString("latin1", 4, 8) === "moov") {
        const body = len - header;
        if (body > MOOV_MAX) return null;
        const buf = Buffer.alloc(body);
        await fh.read(buf, 0, body, p + header);
        return buf;
      }
      p += len;
    }
    return null;
  } finally {
    await fh.close();
  }
}

/** Video containers store UTC (mvhd) or an offset-aware date (Apple
 *  creationdate). Offset-aware → wall-clock time where it was shot;
 *  UTC → this machine's local time, matching exiftool's QuickTimeUTC. */
export function videoLocalTime(iso: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(iso.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, s, tz] = m;
  if (tz && tz !== "Z" && !/^[+-]00:?00$/.test(tz)) return `${y}:${mo}:${d} ${h}:${mi}:${s}`;
  return fmtLocal(new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)));
}

function fmtLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function parseIso6709(s: string): [number, number] | null {
  const m = /^([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(s.trim());
  return m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
}

/** Apple's moov/meta: keys (names) + ilst (values, indexed 1-based). */
function appleKeys(buf: Buffer, meta: Box): Map<string, string> {
  const out = new Map<string, string>();
  // QuickTime meta is a plain box; MP4 meta is a full box (4 extra bytes)
  const off = buf.toString("latin1", meta.start + 4, meta.start + 8) === "hdlr" ? 0 : 4;
  const inner: Box = { type: "meta", start: meta.start + off, end: meta.end };
  const keys = child(buf, inner, "keys");
  const ilst = child(buf, inner, "ilst");
  if (!keys || !ilst) return out;
  const names: string[] = [];
  let p = keys.start + 8; // version/flags + entry count
  while (p + 8 <= keys.end) {
    const size = buf.readUInt32BE(p);
    if (size < 8 || p + size > keys.end) break;
    names.push(buf.toString("utf8", p + 8, p + size));
    p += size;
  }
  for (const item of boxes(buf, ilst.start, ilst.end)) {
    const idx = buf.readUInt32BE(item.start - 4);
    const data = child(buf, item, "data");
    const name = names[idx - 1];
    if (name && data && data.end - data.start >= 8) out.set(name, buf.toString("utf8", data.start + 8, data.end));
  }
  return out;
}

async function readVideo(file: string): Promise<ExifData | null> {
  const buf = await readMoov(file);
  if (!buf) return null;
  const moov: Box = { type: "moov", start: 0, end: buf.length };
  const out: ExifData = {};
  const meta = child(buf, moov, "meta");
  const apple = meta ? appleKeys(buf, meta) : new Map<string, string>();

  // date: Apple creationdate (offset-aware) wins over mvhd (UTC), like nom-exif
  const created = apple.get("com.apple.quicktime.creationdate");
  let date = created ? videoLocalTime(created.replace(/([+-]\d{2})(\d{2})$/, "$1:$2")) : null;
  const mvhd = child(buf, moov, "mvhd");
  if (!date && mvhd && mvhd.end - mvhd.start >= 16) {
    const v1 = buf[mvhd.start] === 1;
    const secs = v1 ? Number(buf.readBigUInt64BE(mvhd.start + 4)) : buf.readUInt32BE(mvhd.start + 4);
    if (secs > 0) date = videoLocalTime(new Date(QT_EPOCH_MS + secs * 1000).toISOString().replace(/\.\d+Z$/, "Z"));
  }
  if (date) out.DateTimeOriginal = date;

  // location: Apple ISO6709 key, else udta/©xyz (Android)
  let loc = apple.get("com.apple.quicktime.location.ISO6709") ?? null;
  const udta = child(buf, moov, "udta");
  const xyz = udta && child(buf, udta, "\u00a9xyz");
  if (!loc && xyz && xyz.end - xyz.start > 4) loc = buf.toString("utf8", xyz.start + 4, xyz.end);
  const ll = loc ? parseIso6709(loc) : null;
  if (ll) [out.GPSLatitude, out.GPSLongitude] = ll;

  for (const [k, key] of [["Make", "com.apple.quicktime.make"], ["Model", "com.apple.quicktime.model"]] as const) {
    const v = cleanText(apple.get(key));
    if (v) out[k] = v;
  }
  return normalize(out);
}

// ---------- exiftool fallback ----------

async function readExiftool(appRoot: string, file: string): Promise<ExifData | null> {
  const bin = await exiftoolPath(appRoot);
  return new Promise<ExifData | null>((resolve) => {
    execFile(bin, [
      "-j", "-n", "-api", "QuickTimeUTC",
      "-DateTimeOriginal", "-CreationDate", "-CreateDate", "-GPSLatitude", "-GPSLongitude",
      "-Make", "-Model", "-Artist", "-Album", file,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const arr = JSON.parse(stdout);
        const first = Array.isArray(arr) ? arr[0] : null;
        resolve(first && typeof first === "object" ? normalize(first as ExifData) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

/** Valid "YYYY:MM:DD HH:MM:SS" prefix of an EXIF date, or null for blanks,
 *  placeholder zeros ("0000:00:00 …") and the 1904 QuickTime epoch. */
function validExifDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const head = v.trim().slice(0, 19);
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(head);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  const real = dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && h < 24 && mi < 60 && s < 60;
  return real && y > 1904 ? head : null;
}

/** Shared cleanup for native and exiftool output: CreationDate/CreateDate fill in a
 *  missing DateTimeOriginal, invalid dates are dropped, and 0,0 / out-of-range GPS is dropped. */
export function normalize(v: ExifData): ExifData {
  const out: ExifData = { ...v };
  // CreationDate: Apple's offset-aware video date (exiftool name), wall-clock time
  const date = [v.DateTimeOriginal, v.CreationDate, v.CreateDate].map(validExifDate).find(Boolean);
  delete out.CreationDate;
  delete out.CreateDate;
  if (date) out.DateTimeOriginal = date;
  else delete out.DateTimeOriginal;
  const lat = v.GPSLatitude, lon = v.GPSLongitude;
  const gpsOk = typeof lat === "number" && typeof lon === "number" &&
    Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && !(lat === 0 && lon === 0);
  if (!gpsOk) {
    delete out.GPSLatitude;
    delete out.GPSLongitude;
  }
  return out;
}

// shortcut: nearest-city country lookup (~40 cities) instead of polygon data —
// fine for photo organization; swap in a full city DB before shipping "city" mode publicly.
const CITIES: [name: string, country: string, lat: number, lon: number][] = [
  ["New York", "United States", 40.71, -74.01], ["Los Angeles", "United States", 34.05, -118.24],
  ["Chicago", "United States", 41.88, -87.63], ["Toronto", "Canada", 43.65, -79.38],
  ["Mexico City", "Mexico", 19.43, -99.13], ["Sao Paulo", "Brazil", -23.55, -46.63],
  ["Buenos Aires", "Argentina", -34.60, -58.38], ["Lima", "Peru", -12.05, -77.04],
  ["London", "United Kingdom", 51.51, -0.13], ["Paris", "France", 48.86, 2.35],
  ["Berlin", "Germany", 52.52, 13.41], ["Madrid", "Spain", 40.42, -3.70],
  ["Rome", "Italy", 41.90, 12.50], ["Amsterdam", "Netherlands", 52.37, 4.90],
  ["Vienna", "Austria", 48.21, 16.37], ["Prague", "Czechia", 50.08, 14.44],
  ["Warsaw", "Poland", 52.23, 21.01], ["Kyiv", "Ukraine", 50.45, 30.52],
  ["Stockholm", "Sweden", 59.33, 18.07], ["Oslo", "Norway", 59.91, 10.75],
  ["Copenhagen", "Denmark", 55.68, 12.57], ["Helsinki", "Finland", 60.17, 24.94],
  ["Lisbon", "Portugal", 38.72, -9.14], ["Dublin", "Ireland", 53.35, -6.26],
  ["Athens", "Greece", 37.98, 23.73], ["Istanbul", "Turkey", 41.01, 28.98],
  ["Moscow", "Russia", 55.76, 37.62], ["Cairo", "Egypt", 30.04, 31.24],
  ["Lagos", "Nigeria", 6.52, 3.38], ["Nairobi", "Kenya", -1.29, 36.82],
  ["Johannesburg", "South Africa", -26.20, 28.05], ["Casablanca", "Morocco", 33.57, -7.59],
  ["Dubai", "UAE", 25.20, 55.27], ["Tel Aviv", "Israel", 32.09, 34.78],
  ["Mumbai", "India", 19.08, 72.88], ["Delhi", "India", 28.61, 77.21],
  ["Bangkok", "Thailand", 13.76, 100.50], ["Singapore", "Singapore", 1.35, 103.82],
  ["Jakarta", "Indonesia", -6.21, 106.85], ["Hong Kong", "Hong Kong", 22.32, 114.17],
  ["Shanghai", "China", 31.23, 121.47], ["Beijing", "China", 39.90, 116.41],
  ["Seoul", "South Korea", 37.57, 126.98], ["Tokyo", "Japan", 35.68, 139.69],
  ["Manila", "Philippines", 14.60, 120.98], ["Sydney", "Australia", -33.87, 151.21],
  ["Melbourne", "Australia", -37.81, 144.96], ["Auckland", "New Zealand", -36.85, 174.76],
];

function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function nearestCity(lat: number, lon: number): { city: string; country: string } | null {
  let best: { city: string; country: string; d: number } | null = null;
  for (const [city, country, clat, clon] of CITIES) {
    const d = haversine(lat, lon, clat, clon);
    if (!best || d < best.d) best = { city, country, d };
  }
  return best;
}

export type PhotoMode = "year" | "month" | "date" | "country" | "city";

export async function photoGroup(appRoot: string, f: FileInfo, mode: PhotoMode): Promise<string> {
  const ex = await readExif(appRoot, f);
  if (!ex) return "No EXIF";
  const taken = String(ex.DateTimeOriginal ?? "");
  if (!taken) return "No date";
  const iso = taken.slice(0, 10).replace(/:/g, "-"); // 2021:07:04 -> 2021-07-04
  if (mode === "year") return iso.slice(0, 4);
  if (mode === "month") return iso.slice(0, 7);
  if (mode === "date") return iso;
  if (typeof ex.GPSLatitude === "number" && typeof ex.GPSLongitude === "number") {
    const near = nearestCity(ex.GPSLatitude, ex.GPSLongitude);
    if (mode === "country") return near?.country ?? "Unknown country";
    if (mode === "city") return near?.city ?? "Unknown city";
  }
  return "No GPS";
}

export type AudioMode = "artist" | "album" | "artist-album";

/** One folder name from untrusted metadata: no separators, no "..", never empty. */
export function metaSegment(v: unknown, fallback: string): string {
  return sanitizeSegment(String(v ?? "")) || fallback;
}

export async function audioGroup(appRoot: string, f: FileInfo, mode: AudioMode): Promise<string> {
  const ex = await readExif(appRoot, f);
  if (!ex) return "No tags";
  // tags come from downloaded files: "../../x" or "/etc" must stay one plain folder name
  const artist = metaSegment(ex.Artist, "Unknown artist");
  const album = metaSegment(ex.Album, "Unknown album");
  if (mode === "artist") return artist;
  if (mode === "album") return album;
  return `${artist}/${album}`;
}
