export {};

declare global {
  interface FileInfo {
    path: string; dir: string; name: string; ext: string; type: string;
    size: number; mtime: number; ctime: number; atime: number; isDir: boolean;
  }
  interface Window {
    organizer: {
      getSettings(): Promise<unknown>;
      setSettings(s: unknown): Promise<void>;
      pickFolder(): Promise<string | null>;
      quickDirs(): Promise<unknown>;
      pathForFile(file: File): string;
      scan(dir: string, recursive: boolean): Promise<unknown>;
      group(mode: string, files: unknown[]): Promise<unknown>;
      getRules(): Promise<unknown>;
      setRules(cfg: unknown): Promise<void>;
      matchRules(files: unknown[], cfg: unknown): Promise<unknown>;
      contentContains(f: unknown, needle: string): Promise<boolean>;
      contentGroup(files: unknown[]): Promise<unknown>;
      photoGroup(mode: string, files: unknown[]): Promise<unknown>;
      audioGroup(mode: string, files: unknown[]): Promise<unknown>;
      tagsGroup(files: unknown[]): Promise<unknown>;
      ebookGroup(mode: string, files: unknown[]): Promise<unknown>;
      organize(srcDir: string, plan: unknown[]): Promise<unknown>;
      historyList(dirName: string): Promise<string[]>;
      historyRead(file: string): Promise<unknown>;
      historyUndo(file: string): Promise<unknown>;
      historyDelete(file: string): Promise<void>;
      historyClear(dirName: string): Promise<void>;
      autoGet(): Promise<unknown>;
      autoSet(rules: unknown[]): Promise<boolean>;
      telemetrySet(on: boolean): Promise<void>;
      onClose(cb: () => void): void;
      onProgress(cb: (p: { label: string; done: number; total: number }) => void): void;
      onDrop?(cb: (path: string) => void): void;
      confirmClose(): Promise<void>;
    };
  }
}
