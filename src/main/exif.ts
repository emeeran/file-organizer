import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { FileInfo } from "./types";

// EXIF via bundled exiftool, falling back to PATH (PRD FR-7.1).
// The reference shipped only the Windows binary — every platform ships here.

export interface ExifData {
  DateTimeOriginal?: string;
  GPSLatitude?: number;
  GPSLongitude?: number;
  Artist?: string;
  Album?: string;
  [k: string]: unknown;
}

let cachedBin: string | null | undefined; // undefined = not probed

export async function exiftoolPath(appRoot: string): Promise<string | null> {
  if (cachedBin !== undefined) return cachedBin;
  const bin = process.platform === "win32" ? "exiftool.exe" : "exiftool";
  const dir = process.platform === "win32" ? "win" : "pl";
  const candidates = [
    path.join(appRoot, "resources", "exiftool", dir, bin),
    path.join(appRoot, "resources", "exiftool", dir, `${bin}${
      process.platform === "win32" ? "" : ""
    }`),
  ];
  for (const c of candidates) {
    try {
      await fs.access(c);
      cachedBin = c;
      return cachedBin;
    } catch { /* next */ }
  }
  cachedBin = bin; // hope it is on PATH; execFile will fail gracefully per call
  return cachedBin;
}

export function exiftoolAvailable(): boolean {
  return cachedBin !== null;
}

const exifCache = new Map<string, { mtime: number; data: ExifData | null }>();

export async function readExif(appRoot: string, f: FileInfo): Promise<ExifData | null> {
  if (f.isDir) return null;
  try {
    const st = await fs.stat(f.path);
    const hit = exifCache.get(f.path);
    if (hit && hit.mtime === st.mtimeMs) return hit.data;
    const bin = await exiftoolPath(appRoot);
    if (!bin) return null;
    const data = await new Promise<ExifData | null>((resolve) => {
      execFile(bin, ["-j", "-n", "-DateTimeOriginal", "-GPSLatitude", "-GPSLongitude", "-Artist", "-Album", f.path],
        { maxBuffer: 4 * 1024 * 1024, timeout: 10_000 },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const arr = JSON.parse(stdout);
            resolve(Array.isArray(arr) ? (arr[0] as ExifData) ?? null : null);
          } catch {
            resolve(null);
          }
        });
    });
    exifCache.set(f.path, { mtime: st.mtimeMs, data });
    return data;
  } catch {
    return null;
  }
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
  return mode === "country" ? "No GPS" : "No GPS";
}

export type AudioMode = "artist" | "album" | "artist-album";

export async function audioGroup(appRoot: string, f: FileInfo, mode: AudioMode): Promise<string> {
  const ex = await readExif(appRoot, f);
  if (!ex) return "No tags";
  const artist = String(ex.Artist ?? "").trim() || "Unknown artist";
  const album = String(ex.Album ?? "").trim() || "Unknown album";
  if (mode === "artist") return artist;
  if (mode === "album") return album;
  return `${artist}/${album}`;
}
