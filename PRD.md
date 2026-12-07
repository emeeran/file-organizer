# PRD — File Organizer (working title "file-org")

**Version:** 1.0 · **Date:** 2026-12-05 · **Status:** Draft for review
**Reference product:** Easy File Organizer 3.4.4 (Qiplex) — behaviors below are observed from the shipped Linux Snap (see `easy-file-organizer-report.md`), not copied from marketing claims.
**Goal:** A cross-platform desktop app that organizes files into folders by rules, metadata, and content — one click, reversible, fast.

---

## 1. Summary

Build an Electron-based file organizer with feature parity to Easy File Organizer's observed core: folder scan → live chart preview → rule-based destination mapping → one-click move/copy → full undo and text history. The clone must fix the reference product's security and privacy defects (insecure Electron config, TLS bypass, license keys in telemetry) while matching its workflow, which is the product's real differentiator: **preview-then-apply with always-reversible results**.

## 2. Goals

1. Core organizing loop (scan → preview → organize → undo) works flawlessly on 10k-file folders.
2. Rule engine covers ≥ 95% of real-world "clean up my Downloads/Desktop/Photos" scenarios without scripts.
3. Users can always undo any organize operation, even after app restart.
4. Ships hardened (safe Electron defaults) and privacy-respecting (opt-in telemetry, no PII in events).
5. Runs on Windows, macOS, Linux with one codebase.

## 3. Non-goals (v1)

- Cloud sync, accounts, or mobile apps.
- Duplicate finding, disk cleanup, renaming tools (Qiplex sells these separately; out of scope).
- Deleting files by rule (organizing = move/copy only in v1; "delete" is a v2 evaluation).
- In-app purchases (see §8 — one license flow, no store IAPs in v1).

## 4. Users & jobs

| Persona | Job to be done |
|---|---|
| Home user, "messy Downloads" | "Sort my Downloads into Documents/Pictures/Installers in one click" |
| Photo hoarder | "Group photos by year/month and country where they were taken" |
| Music collector | "Sort audio by artist/album from tags" |
| Power user | "Define custom rules and templates once, apply to any folder" |

## 5. Core loop (v1, MUST — parity with observed behavior)

```
Start screen (recent + quick dirs) → Add folder(s) → Scan
  → Live preview: donut chart + per-group file lists
  → Smart filters (preselect file categories) and/or Rules
  → Destination preview (which file → which folder)
  → Organize (move or copy) with progress
  → Undo / History
```

### FR-1 Folder selection
- FR-1.1 Add folder via picker, drag-and-drop, path paste; drive/root paths supported (`/` shown as "My Disk", `X:\` accepted on Windows).
- FR-1.2 Recent folders list persisted locally.
- FR-1.3 Recursive toggle (include subfolders in scan/organize) with subfolder-aware mode.

### FR-2 Scan & file info model
- FR-2.1 Build per-file record: path, name, extension, type category (from extension map), size, mtime/ctime/atime, dir flag. Type map must ship with ≥ 60 categories and hundreds of extensions (parity: `ext-types.json` pattern), user-extendable.
- FR-2.2 Grouping modes: Type, Extension (A–Z), Size buckets, Date, Rules result, EXIF, Tags, Content class.
- FR-2.3 In-memory DB shape (parity, simplifiable): `{ dest: {folder: [files]}, chart: {}, files: [], dirs: [], rule_files: [] }` — but **must not** share mutable globals across modules (see §9).

### FR-3 Live preview
- FR-3.1 Donut chart (chart.js-class) of groups with counts; legend click filters; empty-group suppression.
- FR-3.2 File/dir lists per group with hover preview; preview list capped (~100 entries for name groups, ~3000 for extension/alpha groups) with count indicator.
- FR-3.3 Preview updates reactively on rules/destination/filter changes (target < 100 ms re-render on 5k files).

### FR-4 Smart filters
- FR-4.1 One-click category preselection (Images, Documents, Archives, Audio, Video, Code, Fonts, Executables, …) drawn from the type map.
- FR-4.2 Filters compose with rules (AND) and are visible in preview.

### FR-5 Rules engine (v1 MUST — full parity matrix)

| Field | Conditions |
|---|---|
| Name | contains, starts with, ends with, is (comma-separated lists), does not contain, regex |
| Type | is, is not (category from type map) |
| Extension | is, is not (comma list) |
| Size | greater than, less than, equals, not equals (human units, e.g. "10 MB") |
| Path | contains, starts with, ends with, is, not contains, regex |
| Content | contains / does not contain (text extraction for txt, pdf, docx, office docs) |
| Tag | contains, starts/ends, is, regex, not contain (OS extended attributes; macOS Finder tags, Windows/NTFS via alt stream or xattr) |
| Photo / Audio | EXIF conditionals (see FR-7) |
| Date created / modified / accessed | last N days, exactly, before, after, today, yesterday, this month, this year (UTC day granularity) |

- FR-5.1 Rules combine with OR (match any, first-match wins, rule name feeds destination) or AND (all must match).
- FR-5.2 Rule with empty condition matches all files (only when it's the single rule).
- FR-5.3 Rules saved per app (global set), import/export as JSON.
- FR-5.4 Destination per rule: static path, template, or "dirs from rules" (use matched value as folder name).
- FR-5.5 Multi-level destination templates (parity: `type/extension`, `year/month`, up to N levels).

### FR-6 Organize
- FR-6.1 Move (default) or copy; per-run choice.
- FR-6.2 Same-name collision policy: **Add suffix (default), Keep, Overwrite** — user-settable, persisted.
- FR-6.3 Folders themselves can be organized items (moved into `Folders/`), with guards: skip a source folder containing files still being organized in the same run; skip folders that were already organized into this run.
- FR-6.4 Progress UI (chart overlay + counters: organized / failed); failed files never abort the batch; failures listed at the end.
- FR-6.5 Confirm dialog before applying: source dir, per-destination counts, move/copy, subfolder inclusion.
- FR-6.6 Auto-created destination dirs are tracked for empty-dir cleanup after undo.

### FR-7 Metadata organizing (photo/audio)
- FR-7.1 EXIF via bundled exiftool (Windows `exiftool.exe`, macOS/Linux `exiftool` **must be shipped for all three platforms** — the reference product ships only the Windows binary, breaking the feature on Linux: known defect, do not reproduce).
- FR-7.2 Photo subfolders: year, month, date-taken, country (GPS → country code), city (nearest-city via offline city DB + geo distance).
- FR-7.3 Audio subfolders from tags: artist, album, artist/album.
- FR-7.4 EXIF cache per path; missing EXIF → "No EXIF" group, never skipped silently.

### FR-8 Auto organize
- FR-8.1 Auto rules: source dir + destination + rule set; run automatically on file creation/modification (fs watcher) and optionally on interval.
- FR-8.2 Rule enable/disable; start-on-login (OS autostart) toggle; watcher must survive app restart.
- FR-8.3 Auto history separate from manual history.
- FR-8.4 Free-tier cap applies (see §8) — same enforcement point as manual organize.

### FR-9 Undo & history
- FR-9.1 Every organize writes a history log: text file per operation in `appData/<App>/history/<dirname>/<timestamp>.txt`, lines `ORGANIZED - <src> -> <dest>` (+ status/error).
- FR-9.2 Undo = parse log, move files back, remove now-empty app-created dirs; undo is itself logged; multiple sequential undos supported; "undone" state persisted.
- FR-9.3 History browser: per-dir list of operations, view log in OS default editor, delete one / clear all (with confirm).
- FR-9.4 Undo must survive restart (logs are the source of truth, not memory).

### FR-10 Settings & app plumbing
- FR-10.1 Settings modal: move/copy default, recursive default, same-name policy, preview limit, multi-level toggle, dark mode (Light/Dark/system), autostart.
- FR-10.2 Dark/light themes; window min-size; remember window state.
- FR-10.3 Tray icon (open, quit); single-instance lock; safe two-step close.
- FR-10.4 Snap/Store-aware messages where OS integration differs (e.g., removable-media permission hint on Snap).

## 6. UX requirements

- FR-11.1 Three-pane layout (folders | chart | file lists) with resizable split panes.
- FR-11.2 Start screen with hero folders (Desktop, Downloads, Documents, Pictures, Music, Videos — resolved per-OS, **not** fake-resolved like the reference's inert free-tier code).
- FR-11.3 Toolbar actions always visible: Organize, Undo, Rules, Settings, Preview toggle.
- FR-11.4 All destructive paths (organize, overwrite, clear history) confirm first. File **moves are never silently destructive**.

## 7. Non-functional requirements

| ID | Requirement | Target |
|---|---|---|
| NFR-1 | Organize throughput | ≥ 1000 files/s locally (parity claim: "1000 files in < 1 s"); measured on SSD, no EXIF |
| NFR-2 | Scan 10k files | ≤ 2 s with type/size/date info |
| NFR-3 | Memory | ≤ 300 MB RSS on 10k-file folder (reference allows 32 GB V8 heap — unacceptable; cap ours) |
| NFR-4 | Startup | ≤ 1.5 s to interactive start screen |
| NFR-5 | Long-path + unicode filenames (CJK, RTL, emoji) organize correctly on all OSes; Windows long-path support |
| NFR-6 | i18n-ready strings (the reference has English-only hardcode) — v1 English, structure ready |
| NFR-7 | Crash-safe: killed mid-organize → history log has only completed moves; app relaunch offers to finish/undo |

## 8. Monetization (parity + recommended changes)

**Observed in reference:** free = 30 files/folder hard cap; premium via Paddle (1mo/1yr/lifetime) + per-store IAP; license = client-side key algorithm + POST to vendor server that **fails open**; unlock file is base64(email|key) — trivially forgeable; keys and email local-parts sent to third-party analytics.

**Clone requirements:**
- FR-12.1 Free tier: 30 files per organize (configurable constant); deny dialog with counts and upgrade CTA; auto-organize stops after cap. (Parity)
- FR-12.2 License check: server-verified license (HMAC-signed response, TLS validated, **no client-side key math**), **fails closed only after N consecutive failed checks with a grace period** (reference fails open forever on any error; pick documented middle ground: 14-day offline grace).
- FR-12.3 Store license (email+key) stored with OS keychain protection, not plain base64.
- FR-12.4 No license/email data in analytics, ever.

## 9. Security & privacy (MUST — fixes to reference defects)

| ID | Requirement | Reference defect fixed |
|---|---|---|
| SEC-1 | Electron: `contextIsolation: true`, `nodeIntegration: false`, sandboxed preload with explicit `contextBridge` API; no `@electron/remote`; no webview tag unless justified | renderer had full Node; any XSS = RCE |
| SEC-2 | Strict CSP on all windows; no remote code loading (Paddle script must run in a separate checkout window with audited allowlist, not in the app page) | vendor script injected into app page |
| SEC-3 | Never disable TLS validation anywhere (`NODE_TLS_REJECT_UNAUTHORIZED` stays untouched) | reference disables it during activation |
| SEC-4 | Content rendered in preview (file names, EXIF strings, doc text) is escaped — treat as untrusted input | XSS → RCE path |
| SEC-5 | Electron current-stable major; fuses: runAsNode off, nodeCliInspect off, onlyLoadAppFromAsar on; asar integrity on Windows/macOS | EOL runtime |
| SEC-6 | No bundled binaries beyond exiftool (pinned, hash-verified, per-OS) | — |
| PRI-1 | Telemetry opt-in (off by default), no PII, no file paths, no user names; aggregate counts only; documented event list | reference sends keys/emails/paths |
| PRI-2 | All network calls documented in a privacy page; local-only operation when telemetry off and license cached | — |

## 10. Technical architecture (recommended)

- **Electron + TypeScript**, current-stable Electron; **esbuild bundle** (reference's glob-injected 185 global-scope files is unmaintainable and ships dead code/test pages).
- Main process: scan/copy/move engine (async fs, worker pool sized to CPU), history store, license client, watcher manager.
- Preload: typed `contextBridge` API (`scan`, `organize`, `undo`, `rules`, `settings`, `history`) — replaces both IPC sprawl and `@electron/remote`.
- Renderer: lightweight UI (e.g., Preact/Svelte) + chart lib; state = normalized scan DB in main, projected to renderer.
- Rule engine: pure functions over the file-info record; unit-testable without Electron; rules persisted as JSON with schema version.
- exiftool: spawned per-OS from bundled binary; results cached in memory; EXIF fields normalized internally.
- Packaging: electron-builder → NSIS (Win), dmg (mac), **AppImage + .deb + Snap** (Linux); code-signed on Win/macOS.

## 11. Platform & packaging

| OS | Package | Notes |
|---|---|---|
| Windows 10+ | NSIS installer + MS Store option | long-path manifest; exiftool.exe bundled |
| macOS 12+ (Intel+ARM) | dmg/notarized | `fsevents` watcher; Tags via extended attributes |
| Linux | AppImage, .deb, Snap | Snap: `home` + `removable-media` plugs; exiftool for Linux bundled (fix F7) |

## 12. Milestones

| Milestone | Scope | Exit criteria |
|---|---|---|
| M1 — Core loop (4–6 wk) | FR-1,2,3,6,9 (type/date/size grouping, organize+undo, history) | organize 1k files < 1 s; undo across restart works |
| M2 — Rules (3–4 wk) | FR-4,5 (full condition matrix, AND/OR, templates, import/export) | rule matrix unit-tested ≥ 90% branch coverage |
| M3 — Metadata & auto (3–4 wk) | FR-7,8 (EXIF/GPS/city, audio tags, watchers, autostart) | photo-by-country works on all 3 OSes |
| M4 — Polish & hardening (2–3 wk) | FR-10,11, SEC-*, PRI-*, packaging, licensing (FR-12) | security checklist signed off; 3 OS installers |

## 13. Success metrics

- Activation → first successful organize: < 3 min (median).
- < 1% organize batches with any failed file; 100% of failed batches undoable.
- Undo success rate ≥ 99.5% of moved files.
- Crash-free sessions ≥ 99.5%.
- D30 retention (free) ≥ 15%; conversion ≥ 2% (reference-class benchmark).

## 14. Risks

| Risk | Mitigation |
|---|---|
| Data loss is the cardinal sin of this category | history-log-first design (NFR-7), collision policy default = suffix, extensive move/undo integration tests on temp trees |
| EXIF/city DB size vs bundle size | lazy-load city DB; cap to top ~50k cities |
| Store policies (MS Store / Snap / MAS) sandbox file access | store builds get documented OS-permission UX (reference shows the pattern) |
| Feature creep toward "everything app" (reference sells 8 separate apps) | Non-goals §3 enforced |
| Legal: never copy reference assets, code, or name | clean-room: behaviors documented from analysis, code written fresh; trademark check for name/logo |

## 15. Open questions

1. Business model preference: one-time license (recommended) vs subscription vs freemium without cap?
2. Delete-by-rule (empty-folder cleanup, trashing old files) in v1 or v2?
3. Cloud-drive folders (OneDrive/Dropbox placeholders) — full support or best-effort in v1?
4. Telemetry vendor and self-hosted license server availability before M4.

## 16. Appendix — observed reference behaviors to match or reject

| Observed in reference | Match in clone? |
|---|---|
| Global-scope module soup via `document.write(glob(app/**/*.js))` | Reject — bundle properly (SEC-1) |
| `nodeIntegration: true`, `contextIsolation: false`, `@electron/remote` everywhere | Reject (SEC-1) |
| `NODE_TLS_REJECT_UNAUTHORIZED=0` during activation | Reject (SEC-3) |
| License key computed client-side; unlock file = base64 | Reject (FR-12.2/3) |
| Aptabase telemetry incl. license keys + email local-part | Reject (PRI-1) |
| GA stubbed out but path/username event code still runs | Reject (dead code) |
| Free cap 30 files/folder + auto-stop after 30 | Match (FR-12.1) |
| History = text logs `ORGANIZED - src -> dest` in appData, undo parses logs | Match (FR-9) |
| Same-name policy: Suffix/Keep/Overwrite | Match (FR-6.2) |
| Type map shipped as JSON data (ext → category) | Match (FR-2.1) |
| Folders organized as items with re-entrancy guards | Match (FR-6.3) |
| EXIF binary shipped for Windows only (Linux broken) | Reject — ship all OSes (FR-7.1) |
| 32 GB V8 heap flag `max_memory` | Reject (NFR-3) |
| Snap `--no-sandbox` launcher | Reject |
| Preview limit ~100 (name) / ~3000 (ext-alpha) | Match (FR-3.2) |
| Multi-level templates: type/ext/date/content/filename conversions | Match (FR-5.5, FR-7) |
