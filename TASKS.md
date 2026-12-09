# Tasks — File Organizer (from PRD.md v1.0)

**Status: implementation round 1 complete.** 48/48 engine tests pass, `tsc` clean, esbuild bundles all three processes, benchmark: **6,733 files/s organize** (NFR-1 target ≥ 1,000), 1k-file scan in 14 ms.
Unchecked = intentionally not done in round 1 (noted why). ✦ = milestone exit gate.

---

## M0 — Project scaffold

- [x] T0.1 Init repo: Electron + TypeScript + esbuild, vitest, electron-builder; CI skeleton [§10]
- [x] T0.2 Hardened window shell: contextIsolation, sandboxed preload + typed contextBridge, strict CSP, no nodeIntegration/webview [SEC-1, SEC-2] (fuses → T4.12)
- [ ] T0.3 eslint `no-global-scope` rule in main/ renderer boundaries [§10] — CI (tsc+build+test on 3 OSes) done; linter rule pending

## M1 — Core loop

- [x] T1.1 File-info model + type map (60+ categories, ~200 extensions) [FR-2.1]
- [x] T1.2 Scan engine: async walker, concurrency-bounded, symlink-safe; 1k files ≈ 14 ms [FR-2, NFR-2]
- [x] T1.3 Normalized scan DB + grouping (no shared mutable globals) [FR-2.3]
- [x] T1.4 Folder selection: picker, drag-and-drop (webUtils), path paste, recents, quick dirs [FR-1.1, FR-1.2]
- [x] T1.5 Recursive toggle [FR-1.3]
- [x] T1.6 Grouping: type / extension / size buckets / year-month [FR-2.2]
- [x] T1.7 Preview: SVG donut, legend click-filter, capped lists, hover titles [FR-3.1, FR-3.2]
- [x] T1.8 Reactive regroup on mode/rules change [FR-3.3]
- [x] T1.9 Three panes + draggable gutters + toolbar + start screen (real OS dirs) [FR-11.1–11.3]
- [x] T1.10 Organize engine: move/copy, EXDEV fallback, tracked app-created dirs [FR-6.1, FR-6.6]
- [x] T1.11 Collision policy: suffix / keep / overwrite [FR-6.2]
- [ ] T1.12 Folders-as-items (move subfolders into `Folders/`) with re-entrancy guards [FR-6.3] — scanner emits dirs; organize/undo for dirs pending
- [ ] T1.13 Live per-file progress overlay [FR-6.4] — progress bar + counters for scan/group/organize/undo done; chart overlay pending
- [x] T1.14 History store: one text log per run, per-op lines [FR-9.1]
- [x] T1.15 Undo engine: revert moves, delete copies, empty-dir cleanup, no-op re-undo, restart-safe [FR-9.2, FR-9.4]
- [x] T1.16 History browser: list, undo per run, delete one, clear all [FR-9.3]
- [x] T1.17 Crash-safety: log-append per completed op (kill-safe by construction); covered by roundtrip tests [NFR-7]
- [ ] T1.18 ✦ M1 exit: speed ✓ (6.7k files/s), undo-across-restart ✓; **RSS ≤ 300 MB on 10k files unmeasured** — needs instrumented GUI run

## M2 — Rules engine

- [x] T2.1 Rule model + versioned JSON persistence, pure functions [FR-5]
- [x] T2.2 Evaluators: name/type/ext/size/path/dates (full matrix) [FR-5]
- [x] T2.3 Regex + comma/pipe lists [FR-5]
- [ ] T2.4 Empty-condition-match-all restricted to single rule [FR-5.2] — `contains:""` matches all in any position; enforce parity rule
- [x] T2.5 Destinations: static, template, dirs-from-rules [FR-5.4]
- [x] T2.6 Multi-level templates ({year}/{month}, {artist}/{album}, {type}/{ext}, {date}, {country}/{city}) [FR-5.5]
- [x] T2.7 Rules UI + import/export JSON [FR-5.3]
- [ ] T2.8 Smart-filter UI (one-click category preselection) [FR-4] — `SMART_FILTERS` map shipped; toolbar wiring pending
- [x] T2.9 Content rules: bounded txt reader + pdf-parse 2.x + mammoth, shared cache [FR-5 "Content"]
- [ ] T2.10 ✦ M2 exit: 48 engine tests green; formal ≥90% branch coverage measurement pending

## M3 — Metadata & auto

- [x] T3.1 exiftool integration: per-OS binary layout, PATH fallback, graceful "No EXIF" degrade, mtime cache [FR-7.1, SEC-6]
- [x] T3.2 Photo groups: year/month/date/country/city (nearest-city sample DB + haversine; `shortcut:` full city DB later) [FR-7.2]
- [x] T3.3 "No EXIF" / "No GPS" / "No date" visible groups [FR-7.4]
- [x] T3.4 Audio groups: artist / album / artist-album [FR-7.3]
- [ ] T3.5 Tags: Linux xattr reader + rule conditions done; Finder-tag plist parse + Windows ADS pending [FR-5 "Tag"]
- [x] T3.6 Auto rules: fs.watch recursive, debounced, dest-guarded, single-file organize [FR-8.1]
- [x] T3.7 Auto rules persist + resume on boot; login autostart setting [FR-8.2]
- [x] T3.8 Separate auto history file; session free-cap stop (`shortcut:` per-session counter documented) [FR-8.3, FR-8.4]
- [x] T3.10 Ebook genres: file metadata → Open Library → Google Books (API key in Settings), sorted into the books-organizer genre folders; e2e with a stubbed catalog — CBZ/FB2/DJVU, ISBNs inside PDF pages and TOC keyword search pending
- [ ] T3.9 ✦ M3 exit: photo-by-country on 3 real OSes — needs packaged runs with exiftool binaries

## M4 — Polish, hardening, packaging

- [x] T4.1 Settings modal: move/copy, collision policy, theme, preview limit, autostart, multi-level, telemetry [FR-10.1]
- [ ] T4.2 Window state remember [FR-10.2] — themes, tray, single-instance, safe close done
- [ ] T4.3 Store-permission UX (Snap removable-media hint, macOS bookmarks) [FR-10.4]
- [ ] T4.4 Unicode/RTL/long-path test suite + Windows manifest [NFR-5]
- [ ] T4.5 i18n string extraction [NFR-6]
- [ ] T4.6 Free tier: 30-file cap in engine + deny dialog with counts [FR-12.1] — implemented in an earlier iteration, since dropped from the codebase (no cap in either build); decide with T5.3
- [ ] T4.7 License: HMAC-signed server responses, TLS validated, 14-day grace → free, safeStorage at rest [FR-12.2, FR-12.3, SEC-3] — was implemented in an earlier iteration, since dropped; no license UI or endpoint in either build
- [ ] T4.8 Checkout in separate window (Paddle/web) [SEC-2] — no checkout integration yet
- [x] T4.9 Telemetry: opt-in default-off, event allowlist, aggregate only, local log fallback, docs [PRI-1, PRI-2]
- [ ] T4.10 Fuzz fixtures for hostile filenames in previews [SEC-4] — textContent-only rendering done; fuzz suite pending
- [ ] T4.11 Packaging runs (NSIS/dmg/AppImage/deb/snap configs written; binaries + signing pending) [§11]
- [ ] T4.12 Fuses (runAsNode/nodeCliInspect off, asar integrity) + security audit sign-off [SEC-5, SEC-6]
- [ ] T4.13 ✦ M4 exit: instrumented install + kill/undo E2E on 3 OSes

## Continuous

- [ ] T5.1 Benchmark in CI (ad-hoc bench exists: `scan 14 ms / organize 6.7k files/s` locally) [NFR-1..3]
- [x] T5.2 Move/undo integration tests on temp trees, run in CI per PR [§14]
- [ ] T5.3 Business-model / delete-by-rule / cloud-drive / license-server decisions [§15 Q1–Q4]

---

## M5 — Tauri 2 + Rust rebuild (0.3.x) — FROZEN 2026-12-09

Frozen: Electron is the supported build; see `src-tauri/FROZEN.md`. Open items below are won't-do while frozen.

- [x] T5.4 Rust backend: scan, groups, rules, organize/undo/history, content, exif/tags, ebook catalogs, auto watchers, telemetry, settings — 25 Rust unit tests
- [x] T5.5 Shared renderer: `src/tauri/bridge.ts` exposes the same `window.organizer` API over `invoke`/`listen`; `npm run ui` → `dist-ui/`
- [x] T5.6 Shell parity: tray (Open/Quit), single-instance, two-step close handshake, autostart, native folder picker, drag-and-drop paths, progress events
- [x] T5.7 Package: `npm run dist:tauri` → `File Organizer_<version>_amd64.deb` (3.35 MB, ~7.8 MB installed) — poppler-utils + webkit2gtk deps (0.3.1/0.3.2: clean rebuilds, smoke-tested 19/19)
- [x] T5.8 Smoke test of the built deb under Xvfb: start screen, scan, type/ebook grouping, organize, undo, history, settings, autostart, auto-organize watcher, single-instance (private D-Bus), window close — committed as `tests/tauri-smoke/smoke.mjs` (xtool + OCR-driven, 19 checks). Found + fixed: the auto dialog dropped each rule's conditions (`rules: []`) and its id on save, so rules saved from the UI could never match a file — `collectAutoRules` now preserves both (renderer shared by both builds)
- [ ] ~~T5.9~~ (frozen) Tray menu verification on a real desktop session (single-instance IS now covered by the smoke test via a private D-Bus session; Xvfb has no tray host)
- [ ] ~~T5.10~~ (frozen) macOS/Windows Tauri targets need the same assets/icons and a real-machine exiftool run

## M6 — Review fixes (Electron; from the 2026-12-09 code review)

Electron-only now that Tauri is frozen. Regression tests: `tests/safety.test.ts` (data safety, rules, auto), `tests/ebook.test.ts` (opt-in lookups, oversized EPUB chapter), e2e (preview/confirm/undo flow).
Notes: the main process now keeps the last scan and the renderer sends file *paths* (grouping, plans);
overwrite backups live next to each run log as `<log>.replaced/`; history folders are `<leaf>-<hash>` (old per-leaf logs still listed when their header names this folder).

Data safety
- [x] T6.1 Metadata path traversal: sanitize every segment of audio/tag group keys; `destFor`/`joinDest` must not keep `..` or treat metadata keys as absolute; main rejects destinations outside srcDir unless rule-set (`renderer.ts` destFor/joinDest, `exif.ts` audioGroup, `tags.ts`)
- [x] T6.2 Undo overwrites a newer file at the original path — check `src` is free, else restore with a suffix (`history.ts` undo)
- [x] T6.3 Re-running a recursive organize renames files already in their destination (`x (1).jpg`) — skip when dest dir is the file's own dir (`organize.ts`)
- [x] T6.4 Overwrite policy is unrecoverable — trash/back up the replaced file and log it so undo can restore (FR-11.4)
- [x] T6.5 Undo across drives fails (plain `rename`) — reuse the cross-device move helper (`history.ts`)
- [x] T6.6 History keyed by folder basename + 1 s timestamps — key by full-path hash, ms timestamps, exclusive create (`organize.ts`)
- [x] T6.7 Absolute rule destinations become relative (`/mnt/usb/x` → `<src>/mnt/usb/x`, `C:/x` → `C-/x`) — preserve root/drive in `expandTemplate` (`rules.ts`)
- [x] T6.8 Unreadable files (encrypted PDF etc.) satisfy `not-contains` — tri-state extraction result (`extract.ts`, `rules.ts`)
- [x] T6.9 Auto-organize: wait for size/mtime to settle; ignore `.crdownload/.partial/.!qB/.aria2/.opdownload`; serialize events to avoid same-name overwrite races (`auto.ts`)
- [x] T6.10 Main trusts renderer paths: `history:delete` unlinks any path; validate IPC payloads, resolve history ids under historyRoot (`main.ts`)
- [x] T6.11 Undo can rmdir a destination folder that existed before the run (`organize.ts` created-dirs)
- [x] T6.12 Copy fallback loses mtime and can leave partial files — temp name + utimes + rename (`organize.ts`)

Broken behaviour
- [x] T6.13 Auto rules created in the UI have no conditions and never match — add a condition editor (or reuse global rules); fix misleading status line
- [x] T6.14 Settings writes clobber each other (stale `state.settings`; can re-enable telemetry) (`renderer.ts` settings dialog)
- [x] T6.15 `readTags` rejects on Linux when `getfattr` is present (non-zero exit for untagged files) (`tags.ts`)
- [x] T6.16 Regex rule values lowercased and split on `,`/`|` (`\D`→`\d`, `{1,3}` broken) (`rules.ts` splitMulti)
- [x] T6.17 Rule editor: deleted rows reappear, Cancel doesn't revert, ids by row index
- [x] T6.18 Errors swallowed: organize/undo/regroup have no try/catch; scan errors dropped; openDir errors shown in hidden element
- [x] T6.19 Auto-organize sets `type: ""` (use `typeForExt`); `startsWith` dest guard matches `/x/Sorted2` (`auto.ts`)
- [x] T6.20 EPUB metadata lost when a chapter inflates past 1 MB (`ebook.ts` zipText)
- [x] T6.21 Clear history / delete entry have no confirmation; overwrite policy has no warning

Privacy
- [x] T6.22 Ebook online lookups send filename-derived titles/authors of every PDF with no opt-in — add "Look up books online" (default off) + only book-like PDFs (PRI-2)
- [x] T6.23 Telemetry label says "Share" though nothing is sent; settings.json type-checking

Performance / UX
- [x] T6.24 Precompile regexes per rule set; AND-mode short-circuit before expensive content checks (`rules.ts`)
- [x] T6.25 Virtualize file list; stop sending full FileInfo[] over IPC per regroup; cancel for long operations
- [x] T6.26 Preview dialog showing per-file renames/collisions/skips before organize
- [ ] T6.27 CI: run e2e (Electron binary + xvfb on Linux), lint (T0.3), `npm ci`, `npm audit`
