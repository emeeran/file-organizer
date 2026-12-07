// Shared types for main-process engines (pure, no Electron imports)

export interface FileInfo {
  path: string; // absolute
  dir: string; // parent directory
  name: string; // basename without extension
  ext: string; // lowercase extension without dot, '' if none
  type: string; // category from the type map
  size: number;
  mtime: number; // epoch ms
  ctime: number;
  atime: number;
  isDir: boolean;
}

export type GroupMode =
  | "type"
  | "ext"
  | "size"
  | "date"
  | "rules"
  | "photo"
  | "audio"
  | "tags"
  | "content"
  | "ebook";

export type SameName = "suffix" | "keep" | "overwrite";

export interface AppSettings {
  move: boolean; // organize = move (true) or copy (false)
  recursive: boolean;
  sameName: SameName;
  previewLimit: number;
  multiLevel: boolean;
  theme: "light" | "dark" | "system";
  autostart: boolean;
  telemetry: boolean;
  googleBooksKey: string; // optional Google Books API key: adds that catalog to "By ebook genre"
}

export const DEFAULT_SETTINGS: AppSettings = {
  move: true,
  recursive: false,
  sameName: "suffix",
  previewLimit: 100,
  multiLevel: false,
  theme: "system",
  autostart: false,
  telemetry: false,
  googleBooksKey: "",
};

export interface OrganizeResult {
  organized: number;
  copied: number;
  failed: { path: string; error: string }[];
  historyFile: string;
}

export interface UndoResult {
  reverted: number;
  failed: { path: string; error: string }[];
  removedEmptyDirs: string[];
}
