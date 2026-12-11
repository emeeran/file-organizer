// E2E: launch the real app (the built dist/ bundle, preload and renderer) and drive its
// window like a user. Skipped where Electron cannot run — CI installs no Electron binary.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { epub } from "./ebook-fixtures";

const root = process.cwd();
// Outside Electron, require("electron") resolves to the binary path (throws when not installed).
const electron = (() => {
  try {
    return createRequire(import.meta.url)("electron") as string;
  } catch {
    return null;
  }
})();
const hasDisplay = process.platform !== "linux" || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

const FIXTURE = { "photo.jpg": "jpg", "notes.txt": "notes", "report.pdf": "%PDF", "backup.zip": "zip" };

function runApp(electronBinary: string, harness: string, userData: string, inbox: string) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped from the child env on purpose
  const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
  const child = spawn(
    electronBinary,
    // --no-sandbox: Linux blocks Chromium's user-namespace sandbox for binaries it has no profile for
    ["--no-sandbox", `--user-data-dir=${userData}`, harness],
    { env: { ...env, E2E_APP_DIR: root, E2E_INBOX: inbox } }
  );
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d) => (stdout += d));
  child.stderr!.on("data", (d) => (stderr += d));
  // an app that cannot exit must fail the test instead of hanging it
  setTimeout(() => child.kill("SIGKILL"), 30_000).unref();
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((ok) =>
    child.on("exit", (code) => ok({ code, stdout, stderr }))
  );
}

describe.skipIf(!electron || !hasDisplay)("e2e: the real app", () => {
  let tmp: string;
  let inbox: string;
  let run: Awaited<ReturnType<typeof runApp>>;
  let obs: Record<string, unknown>;

  beforeAll(async () => {
    execFileSync(process.execPath, [path.resolve("build.mjs")]); // the app under test is the dist/ bundle
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fo-e2e-"));
    inbox = path.join(tmp, "inbox");
    await fs.mkdir(inbox);
    for (const [name, content] of Object.entries(FIXTURE)) await fs.writeFile(path.join(inbox, name), content);
    // carries only an ISBN, so its genre has to come from the catalog
    await fs.writeFile(path.join(inbox, "book.epub"), epub([], { isbn: "9780306406157", title: "Clean Code" }));

    const harness = path.join(tmp, "harness.js");
    await build({
      entryPoints: [path.resolve("tests/e2e/harness.ts")], outfile: harness,
      bundle: true, platform: "node", format: "cjs", external: ["electron"],
    });
    run = await runApp(electron!, harness, path.join(tmp, "userData"), inbox);

    const line = run.stdout.split("\n").find((l) => l.startsWith("{"));
    if (!line) throw new Error(`The e2e harness produced no result (exit code ${run.code}):\n${run.stderr.slice(-3000)}`);
    obs = JSON.parse(line);
  }, 60_000);

  afterAll(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true });
  });

  it("shows the start screen, then previews a picked folder before moving anything", () => {
    expect(obs.start).toEqual({
      screen: "start",
      quickDirs: ["Home", "Desktop", "Documents", "Downloads", "Pictures", "Music", "Videos"],
    });
    expect(obs.preview).toEqual({
      dir: inbox,
      legend: { archive: "1", ebook: "1", pdf: "1", photo: "1", text: "1" },
      destinations: ["1 → ~/archive", "1 → ~/ebook", "1 → ~/pdf", "1 → ~/photo", "1 → ~/text"],
    });
  });

  it("organizes into one folder per type after the confirm dialog", () => {
    expect(obs.confirm).toEqual(["1 → ~/archive", "1 → ~/ebook", "1 → ~/pdf", "1 → ~/photo", "1 → ~/text"]);
    expect(obs.organized).toBe("5 organized (0 copied). Undo is available.");
    expect(obs.treeAfterOrganize).toEqual([
      "archive", "archive/backup.zip", "ebook", "ebook/book.epub", "pdf", "pdf/report.pdf",
      "photo", "photo/photo.jpg", "text", "text/notes.txt",
    ]);
  });

  it("undoes the run from the history dialog and refuses to undo twice", () => {
    expect(obs.history).toEqual([{ text: "5 ops, 0 undone", button: "Undo", disabled: false }]);
    expect(obs.undone).toBe("Reverted 5 files.");
    expect(obs.treeAfterUndo).toEqual(["backup.zip", "book.epub", "notes.txt", "photo.jpg", "report.pdf"]);
    expect(obs.historyAfterUndo).toEqual([{ text: "5 ops, 5 undone", button: "Undone", disabled: true }]);
    expect(obs.treeAfterUndoAgain).toEqual(obs.treeAfterUndo);
  });

  it("sorts ebooks into genre folders and leaves everything else where it is", () => {
    // report.pdf is not a readable book, so the catalog has nothing for it
    expect(obs.genrePreview).toEqual({
      legend: { "(not an ebook)": "3", "No genre": "1", "Technology & Computing": "1" },
      destinations: ["1 → ~/No genre", "1 → ~/Technology & Computing"],
    });
    expect(obs.genreConfirm).toEqual(["1 → ~/No genre", "1 → ~/Technology & Computing"]);
    // the same lookup also answers the other groupings of the "By ebook details" option
    expect(obs.authors).toEqual(["(not an ebook)", "Robert C. Martin", "Unknown author"]);
    expect(obs.genreOrganized).toBe("2 organized (0 copied). Undo is available.");
    expect(obs.treeAfterGenreOrganize).toEqual([
      "No genre", "No genre/report.pdf", "Technology & Computing", "Technology & Computing/book.epub",
      "backup.zip", "notes.txt", "photo.jpg",
    ]);
    expect(existsSync(path.join(tmp, "userData", "catalog-cache.json"))).toBe(true); // the answer is kept for next time
  });

  it("logs no errors in the renderer", () => {
    expect(obs.rendererErrors).toEqual([]);
  });

  it("closes its window and exits", () => {
    expect(run.code, "the app kept running after its window was closed").toBe(0);
  });
});
