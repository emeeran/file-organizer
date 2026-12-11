// E2E harness. Electron runs this file as the app's main process: it loads the real
// dist/main.js, drives the real window through the real UI and prints what it saw as
// one JSON line on stdout. tests/e2e.test.ts bundles and spawns it and owns the assertions.
import { app, BrowserWindow, dialog } from "electron";
import fsSync, { promises as fs } from "node:fs";
import path from "node:path";

const inbox = process.env.E2E_INBOX!;

// A native file dialog cannot be scripted, so the picker answers with the fixture folder.
dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [inbox] });
// Catalog lookups must never reach the network from a test: answer like Open Library would.
globalThis.fetch = (async () =>
  new Response(JSON.stringify({
    "ISBN:9780306406157": {
      title: "Clean Code",
      authors: [{ name: "Robert C. Martin" }],
      publishers: [{ name: "Addison-Wesley" }],
      subjects: [{ name: "Computers" }, { name: "Programming" }],
    },
  }), { status: 200 })) as typeof fetch;
// online book lookups are opt-in; this run uses the fake catalog above
fsSync.mkdirSync(app.getPath("userData"), { recursive: true });
fsSync.writeFileSync(path.join(app.getPath("userData"), "settings.json"), JSON.stringify({ onlineLookup: true }));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- must load the built app after the stubs above
require(path.join(process.env.E2E_APP_DIR!, "dist", "main.js"));

// ---- snapshots evaluated in the renderer; each returns null until the UI reached that state ----

const startScreen = () => {
  const grid = document.getElementById("quick-dirs")!;
  return grid.childElementCount
    ? { screen: document.body.dataset.screen, quickDirs: [...grid.children].map((b) => b.textContent) }
    : null;
};

const folderPreview = () => {
  if (document.body.dataset.screen !== "app" || !document.querySelector("#legend li")) return null;
  return {
    dir: document.getElementById("current-dir")!.textContent,
    legend: Object.fromEntries(
      [...document.querySelectorAll("#legend li")]
        .map((li) => [li.firstElementChild!.textContent, li.lastElementChild!.textContent])
        .sort()
    ),
    destinations: [...document.querySelectorAll("#dest-list li")].map((li) => li.textContent).sort(),
  };
};

const confirmDialog = () =>
  (document.getElementById("confirm-dialog") as HTMLDialogElement).open
    ? [...document.querySelectorAll("#confirm-list li")].map((li) => li.textContent).sort()
    : null;

const organizeStatus = () => {
  const status = document.getElementById("status-line")!.textContent!;
  return status.includes("organized") ? status : null;
};

const undoStatus = () => {
  const status = document.getElementById("status-line")!.textContent!;
  return status.includes("Reverted") ? status : null;
};

const historyRows = () => {
  if (!(document.getElementById("undo-dialog") as HTMLDialogElement).open) return null;
  return [...document.querySelectorAll("#undo-list li")].map((li) => {
    const button = li.querySelector("button");
    return {
      // "2026-12-06T10-00-00.txt — 4 ops, 0 undone" → "4 ops, 0 undone"; no history → the plain text
      text: li.querySelector("span")?.textContent?.split(" — ").pop() ?? li.textContent,
      button: button?.textContent ?? null,
      disabled: button?.disabled ?? null,
    };
  });
};

const genrePreviewReady = () => {
  const legend = Object.fromEntries(
    [...document.querySelectorAll("#legend li")]
      .map((li) => [li.firstElementChild!.textContent, li.lastElementChild!.textContent])
      .sort()
  );
  // the previous grouping stays on screen until the new one has been looked up
  return "Technology & Computing" in legend
    ? { legend, destinations: [...document.querySelectorAll("#dest-list li")].map((li) => li.textContent).sort() }
    : null;
};

const authorPreviewReady = () => {
  const legend = [...document.querySelectorAll("#legend li")].map((li) => li.firstElementChild!.textContent).sort();
  return legend.includes("Robert C. Martin") ? legend : null;
};

// ---- main-process side ----

async function main(): Promise<void> {
  const win = await new Promise<BrowserWindow>((ok) => app.once("browser-window-created", (_e, w) => ok(w)));
  const wc = win.webContents;
  const rendererErrors: string[] = [];
  wc.on("console-message", (e) => {
    if (e.level === "error") rendererErrors.push(e.message);
  });
  await new Promise<void>((ok) => wc.once("did-finish-load", ok));

  // executeJavaScript only reports "an error was thrown": add what the renderer logged and which script ran
  const exec = (code: string) =>
    wc.executeJavaScript(code).catch((e: unknown) => {
      throw new Error(`${(e as Error).message} | renderer console: ${JSON.stringify(rendererErrors)} | script: ${code.slice(0, 200)}`);
    });
  const click = (selector: string) => exec(`document.querySelector(${JSON.stringify(selector)}).click()`);
  /** Re-run a snapshot every 50 ms until the renderer has reached that state. */
  async function until(snapshot: () => unknown): Promise<unknown> {
    for (let i = 0; i < 400; i++) {
      const state = await exec(`(${snapshot})()`);
      if (state !== null) return state;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error(`The UI never reached the state "${snapshot.name}"`);
  }
  const tree = async () =>
    (await fs.readdir(inbox, { recursive: true })).map((p) => p.split(path.sep).join("/")).sort();

  const start = await until(startScreen);
  await click("#btn-pick");
  const preview = await until(folderPreview);
  await click("#btn-organize");
  const confirm = await until(confirmDialog);
  await click("#btn-confirm-go");
  const organized = await until(organizeStatus);
  const treeAfterOrganize = await tree();
  await click("#btn-undo");
  const history = await until(historyRows);
  await click("#undo-list li button");
  const undone = await until(undoStatus);
  const treeAfterUndo = await tree();
  await click("#btn-undo");
  const historyAfterUndo = await until(historyRows);
  const treeAfterUndoAgain = await tree();
  await click("#btn-undo-close");

  const pick = (id: string, value: string) =>
    exec(`(() => {
      const select = document.getElementById(${JSON.stringify(id)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event("change"));
    })()`);
  await pick("group-mode", "ebook");
  const genrePreview = await until(genrePreviewReady);
  await pick("ebook-mode", "author");
  const authors = await until(authorPreviewReady);
  await pick("ebook-mode", "genre");
  await until(genrePreviewReady);
  await click("#btn-organize");
  const genreConfirm = await until(confirmDialog);
  await click("#btn-confirm-go");
  const genreOrganized = await until(organizeStatus);
  const treeAfterGenreOrganize = await tree();

  const result = JSON.stringify({
    start, preview, confirm, organized, treeAfterOrganize,
    history, undone, treeAfterUndo, historyAfterUndo, treeAfterUndoAgain,
    genrePreview, authors, genreConfirm, genreOrganized, treeAfterGenreOrganize,
    rendererErrors,
  });
  // Closing the window runs the app's close handshake; it must leave nothing running.
  process.stdout.write(`${result}\n`, () => {
    win.close();
    // macOS keeps an app alive without windows, so quit the way the tray's Quit does
    if (process.platform === "darwin") win.once("closed", () => app.quit());
  });
}

main().catch((e: unknown) => {
  console.error(e);
  app.exit(1);
});
