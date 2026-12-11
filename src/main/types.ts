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
  onlineLookup: boolean; // ebook grouping may query Open Library / Google Books (PRI-2: off by default)
  sanitizeNames: boolean; // clean file names (illegal characters, trailing dots, reserved names) when organizing
  removeEmptyDirs: boolean; // after a move, delete source subfolders the run left empty (off by default)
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
  onlineLookup: false,
  removeEmptyDirs: false,
  sanitizeNames: false,
};

export interface OrganizeResult {
  organized: number;
  copied: number;
  skipped: number; // "keep" policy: a same-name file was already there
  unchanged: number; // already in their destination folder
  cancelled?: boolean; // stopped early by the user

  failed: { path: string; error: string }[];
  removedDirs: string[]; // source subfolders this run emptied and deleted (removeEmptyDirs)
  historyFile: string;
}

export interface UndoResult {
  reverted: number;
  restoredAs: { path: string; as: string }[]; // original path was taken: restored under a new name
  failed: { path: string; error: string }[];
  removedEmptyDirs: string[];
}
