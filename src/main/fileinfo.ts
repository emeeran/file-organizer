import type { FileInfo } from "./types";

// Extension -> category map. Categories double as smart-filter groups (PRD FR-4).
const CATEGORIES: Record<string, string[]> = {
  image: ["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "svg", "ico", "psd", "ai", "raw", "cr2", "nef", "orf", "arw", "dng"],
  photo: ["jpg", "jpeg", "png", "heic", "heif", "tif", "tiff", "raw", "cr2", "nef", "orf", "arw", "dng", "webp"],
  video: ["mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "3gp", "ts", "mts"],
  audio: ["mp3", "flac", "wav", "aac", "ogg", "m4a", "wma", "opus", "aiff", "alac", "mid", "midi"],
  document: ["doc", "docx", "odt", "rtf", "pages", "tex", "md", "markdown"],
  spreadsheet: ["xls", "xlsx", "ods", "csv", "tsv", "numbers"],
  presentation: ["ppt", "pptx", "odp", "key"],
  pdf: ["pdf"],
  ebook: ["epub", "mobi", "azw", "azw3", "fb2", "djvu", "cbz", "cbr"],
  archive: ["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "lz4", "cab", "iso"],
  code: ["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "bat", "cmd", "lua", "pl", "r", "sql", "html", "htm", "css", "scss", "vue", "svelte", "dart", "scala", "clj", "ex", "exs", "erl", "hs", "jl", "asm", "ipynb"],
  config: ["json", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "env", "properties", "plist", "reg"],
  font: ["ttf", "otf", "woff", "woff2", "eot", "fon"],
  executable: ["exe", "msi", "msix", "appx", "apk", "deb", "rpm", "appimage", "dmg", "pkg", "bat", "cmd", "app", "jar", "bin", "com", "scr"],
  diskImage: ["iso", "img", "vhd", "vhdx", "vmdk", "vdi", "cue", "bin"],
  database: ["db", "sqlite", "sqlite3", "mdb", "accdb"],
  design: ["fig", "sketch", "xd", "afdesign", "afphoto", "afpub", "indd", "cdr", "xcf", "kra", "clip"],
  model3d: ["obj", "fbx", "stl", "glb", "gltf", "blend", "dae", "3ds", "usdz", "usd"],
  cad: ["dwg", "dxf", "step", "stp", "iges", "igs"],
  subtitle: ["srt", "ass", "ssa", "sub", "vtt"],
  torrent: ["torrent"],
  text: ["txt", "log", "nfo", "srt"],
  certificate: ["pem", "crt", "cer", "key", "pfx", "p12"],
  backup: ["bak", "old", "tmp", "swp", "sav"],
};

// Group names shown as smart filters; fold fine-grained categories onto them.
export const SMART_FILTERS: Record<string, string[]> = {
  Images: ["image"],
  Videos: ["video"],
  Audio: ["audio"],
  Documents: ["document", "spreadsheet", "presentation", "pdf", "ebook", "text"],
  Archives: ["archive", "diskImage"],
  Code: ["code", "config"],
  Fonts: ["font"],
  Executables: ["executable"],
  Design: ["design", "model3d", "cad"],
};

const EXT_TYPE = new Map<string, string>();
// two passes: fine categories (photo, pdf, …) override generic ones (image, document, …)
const FINE = new Set(["photo", "pdf", "diskImage", "presentation", "spreadsheet", "ebook", "subtitle"]);
for (const pass of [0, 1]) {
  for (const [cat, exts] of Object.entries(CATEGORIES)) {
    if (pass === 0 && FINE.has(cat)) continue;
    if (pass === 1 && !FINE.has(cat)) continue;
    for (const e of exts) EXT_TYPE.set(e, cat);
  }
}

export function typeForExt(ext: string): string {
  return EXT_TYPE.get(ext.toLowerCase()) ?? "other";
}

export function typeForFile(f: FileInfo): string {
  return f.isDir ? "folder" : typeForExt(f.ext);
}

export function sizeBucket(size: number): string {
  if (size < 1024) return "Tiny (< 1 KB)";
  if (size < 1024 * 1024) return "Small (< 1 MB)";
  if (size < 10 * 1024 * 1024) return "Medium (1–10 MB)";
  if (size < 100 * 1024 * 1024) return "Large (10–100 MB)";
  if (size < 1024 * 1024 * 1024) return "Huge (100 MB–1 GB)";
  return "Massive (> 1 GB)";
}
