# File Organizer

Cross-platform desktop app that organizes files into folders by rules, metadata and content — one click, always reversible. Built per `PRD.md` (a clean-room clone of Easy File Organizer's workflow, without its security/privacy defects).

**Electron is the supported build.** All fixes and features land in `src/main` (engine), `src/preload` and `src/renderer`.

The **Tauri 2 + Rust** build (`src-tauri/`, `src/tauri/bridge.ts`) is **frozen as of 2026-12-09** at 0.3.2 plus native EXIF parsing (branch `native-exif`). Its code stays in the repo and still builds, but it is not maintained: engine fixes are not ported to Rust, CI does not test it, and it will drift from Electron. See `src-tauri/FROZEN.md` for why and for what it would take to revive it.

## Run

```bash
npm install          # installs Electron binary + all deps
npm run build        # esbuild → dist/
npm start            # launches the app
npm test             # vitest: engine tests, plus an e2e run of the real app (needs the Electron binary and a display)
npm run dist         # electron-builder → release/ (NSIS, dmg, AppImage, deb, snap)
```

### Frozen Tauri build (unmaintained)

Rust ≥ 1.77, `webkit2gtk-4.1`, `cargo-tauri`:

```bash
npm run ui               # esbuild → dist-ui/ (renderer + Tauri bridge)
npm run start:tauri      # cargo tauri dev
npm run dist:tauri       # cargo tauri build --bundles deb → src-tauri/target/release/bundle/deb/
node tests/tauri-smoke/smoke.mjs     # Xvfb + tesseract + gcc; screenshots in tests/tauri-smoke/shots/
```

The renderer is shared, so renderer changes reach the frozen build too; anything that adds or changes an IPC command will not work there unless `src-tauri/src/lib.rs` and `bridge.ts` are updated as well.

## Architecture

```
src/main/       Electron main process
  scan.ts         directory walker + grouping (concurrency-bounded, symlink-safe)
  rules.ts        rule engine: condition matrix, AND/OR, templates, dirs-from-rules
  organize.ts     move/copy engine: collisions, EXDEV fallback, history logging
  history.ts      history parse + undo engine (log is the source of truth)
  exif.ts         exiftool integration + photo/audio grouping (year/month/country/city/artist/album)
  ebook.ts        ebook details: genre/author/publisher/format, file metadata then catalogs
  catalog.ts      Open Library + Google Books lookups (ISBN or title), cached on disk
  genres.ts       the genre folders and the keywords that sort subjects into them
  extract.ts      content rules (txt/pdf/docx text extraction, bounded)
  tags.ts         OS extended-attribute tags
  auto.ts         auto-organize watchers (fs.watch recursive, debounced)
  telemetry.ts    opt-in aggregate counters (default OFF, allowlisted events)
  settings.ts     persisted settings with schema migration
  main.ts         window/tray/single-instance/close handshake + IPC registration + progress events
src/preload/    sandboxed contextBridge API (the only renderer→main channel)
src/renderer/   UI: start screen, three panes, SVG donut chart, rules/auto/settings dialogs
src/tauri/      bridge.ts: same window.organizer API over Tauri invoke/listen
src-tauri/src/  Rust backend mirroring the Electron engines (frozen, unmaintained)
  scan.rs rules.rs organize.rs history.rs exif.rs ebook.rs catalog.rs genres.rs
  extract.rs tags.rs auto.rs telemetry.rs settings.rs engine.rs lib.rs
ui.mjs          builds dist-ui/ (bridge + renderer, Tauri CSP replaces the meta CSP)
tests/          vitest suites for every engine
tests/e2e/      harness that drives the real app window (spawned by tests/e2e.test.ts)
```

The Tauri build reuses `src/renderer` unchanged: `src/tauri/bridge.ts` exposes the
same `window.organizer` surface over `invoke`/`listen`, so the UI has one
implementation for both shells. Business logic is ported to Rust, with the
Electron sources and the vitest suite kept as the behavioural reference.

Security posture (PRD §9): `contextIsolation: true`, `nodeIntegration: false`, sandboxed preload, strict CSP, no remote script loading, no TLS-validation bypass anywhere, Electron fuses and asar integrity configured via `electron-builder.yml`. The Tauri build sets its CSP in `tauri.conf.json`, keeps the typed command surface narrow, and renders text with `textContent` only.

## Ebook details

Pick **By ebook details** and choose **Genre**, **Author**, **Publisher** or **Format** to sort
EPUB, MOBI, AZW, AZW3 and PDF files. Genre folders (`Technology & Computing`, `Health & Fitness`,
`Literary Fiction`, …) and their keywords live in `src/main/genres.ts` (Electron) and
`src-tauri/src/genres.rs` (Tauri) — edit them to rename a folder or add keywords.

A book's details come from the first source that knows them:

1. the metadata stored in the file itself (an EPUB's `dc:title`/`dc:creator`/`dc:publisher`/`dc:subject`,
   a MOBI's EXTH records, a PDF's info dictionary), then the file name;
2. Open Library, looked up by ISBN, or by title and author;
3. Google Books — only after a free API key (Books API enabled) is pasted into Settings.

Only what the chosen grouping needs is fetched: genre asks for subjects, author for authors,
publisher for publishers. Format never asks anyone.

**Privacy:** this mode sends the title, author and ISBN of every ebook and PDF in the folder to
Open Library, and to Google as well when a key is set. Answers are kept for 90 days in
`appData/File Organizer/catalog-cache.json`, so a book is asked about once.

Long passes — scanning, reading metadata and catalogs, organizing, undoing — report realtime
counts and a progress bar below the panes.

Books that no source can place are listed under **No genre**; organizing creates that folder
like any other. Files that are neither ebooks nor PDFs are shown as "(not an ebook)" and never
moved.

## exiftool binaries

EXIF organizing needs exiftool. Place per-OS binaries under:

```
resources/exiftool/win/exiftool.exe   # Windows
resources/exiftool/pl/exiftool        # macOS/Linux
```

Download from <https://exiftool.org> (Artistic License — redistribution permitted with attribution). exiftool is optional: photo and video dates/GPS are parsed natively. It is only a fallback for files the native parser can't read and for audio tags. If no bundled binary is present, the app falls back to an `exiftool` on PATH; if neither exists, those files show a "No EXIF" / "No tags" group instead of failing (FR-7.4). Both builds share this layout (the Tauri deb ships the folder under `/usr/lib/File Organizer/resources/exiftool`).

PDF text (content rules, ISBNs inside PDFs) uses `poppler-utils` (`pdftotext`, `pdfinfo`); the Tauri deb depends on it and degrades to "no text" when missing.

## Telemetry

Off by default (PRD PRI-1). When enabled, only allowlisted aggregate events (`src/main/telemetry.ts`) are recorded — no paths, usernames, or PII. Without an endpoint, counters append to `appData/File Organizer/events.log` locally.

## History / undo format

One text file per organize run: `appData/<App>/history/<folder>/<timestamp>.txt`

```
# organize - /home/me/Downloads - move
ORGANIZED - /home/me/Downloads/a.pdf -> /home/me/organized/PDF/a.pdf
COPIED    - /home/me/Downloads/b.txt -> /home/me/organized/Text/b.txt
FAILED - /home/me/Downloads/c -> /home/me/organized/X/c - EACCES: ...
DIRS - /home/me/organized/PDF|/home/me/organized/Text
```

Undo parses the log (crash-safe: only completed ops are logged), reverts moves, deletes copies, removes emptied app-created dirs, and appends `UNDONE - dest -> src` lines so repeated undos are no-ops.

## CI

`.github/workflows/ci.yml`, on every push and pull request:

- **Ubuntu, macOS, Windows:** `npm ci`, `npm run lint` (typescript-eslint + process-boundary rules: the renderer can't import Node/Electron or engines, engines can't import Electron or UI), `tsc --noEmit`, build, vitest.
- **Ubuntu** also downloads the Electron binary and runs the e2e suite against the real app under Xvfb (`xvfb-run -a npm test`). Elsewhere the e2e suite skips itself.
- **audit:** `npm audit --omit=dev --audit-level=high` on shipped dependencies.

The frozen Tauri build is not tested in CI.
