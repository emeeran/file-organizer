export {};

declare global {
  interface FileInfo {
    path: string; dir: string; name: string; ext: string; type: string;
    size: number; mtime: number; ctime: number; atime: number; isDir: boolean;
  }
  type Groups = Record<string, string[]>; // group key -> file paths of the current scan
  interface Window {
    organizer: {
      getSettings(): Promise<unknown>;
      setSettings(s: unknown): Promise<void>;
      pickFolder(): Promise<string | null>;
      quickDirs(): Promise<unknown>;
      pathForFile(file: File): string;
      scan(dir: string, recursive: boolean): Promise<unknown>;
      group(mode: string): Promise<Groups>;
      cancel(): Promise<void>;
      getRules(): Promise<unknown>;
      setRules(cfg: unknown): Promise<void>;
      matchRules(cfg: unknown): Promise<unknown>;
      contentGroup(): Promise<Groups>;
      photoGroup(mode: string): Promise<Groups>;
      audioGroup(mode: string): Promise<Groups>;
      tagsGroup(): Promise<Groups>;
      ebookGroup(mode: string): Promise<Groups>;
      previewOrganize(plan: unknown[]): Promise<unknown>;
      organize(plan: unknown[]): Promise<unknown>;
      historyList(dir: string): Promise<string[]>;
      historyRead(file: string): Promise<unknown>;
      historyUndo(file: string): Promise<unknown>;
      historyDelete(file: string): Promise<void>;
      historyClear(dir: string): Promise<void>;
      historyOpen?(file: string): Promise<void>;
      autoGet(): Promise<unknown>;
      autoSet(rules: unknown[]): Promise<unknown>;
      telemetrySet(on: boolean): Promise<void>;
      onAutoEvent?(cb: (e: { type: string; ruleId?: string; file?: string; error?: string }) => void): void;
      onClose(cb: () => void): void;
      onProgress(cb: (p: { label: string; done: number; total: number }) => void): void;
      onDrop?(cb: (path: string) => void): void;
      confirmClose(): Promise<void>;
    };
  }
}
