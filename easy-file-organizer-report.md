# Easy File Organizer (Qiplex) — Reverse-Engineering Report

**Analysis date:** 2026-12-05 · **Tooling:** REA (rea-agents 7.0.0) + REA CLI 7.0.0 · **Analyst scope:** shipped Linux (Snap) build, static analysis only

---

## 1. Target identity

| Field | Value | Evidence |
|---|---|---|
| Product | Easy File Organizer 3.4.4 | snap `meta/snap.yaml`, `package.json` |
| Publisher | Qiplex (Snap Store verified) | Snap Store API |
| Channel | Snap stable, revision 70, published 2025-05-05, base core22, strict confinement | Snap Store API |
| Download | `https://api.snapcraft.io/api/v1/snaps/download/pgElCCpZuBz7r8DilYiyUpnc7P469ay2_70.snap` (100,548,608 bytes) | Snap Store API |
| Integrity | SHA-512 matches store metadata exactly: `e29dd69c…2f45d4c554ec2b6f87dc946` | computed at download |
| app.asar | SHA-256 `73b0c5f63e4b0e9729d19ab7bcbc0a0b87051d8a7ec4caf3817fffd5e31fc2af`, 5,042 nodes (4,917 files, 849 dirs), **0 integrity contradictions** | REA `open_binary` + `inspect_artifact` (ev_d6d4db0e…) |
| Runtime | Electron 20.1.0 / Chromium 104.0.5112.102 (Aug 2022, **EOL**) | binary strings |
| Other platforms | Windows (Microsoft Store 9N36DR4W9PJP paid / 9NC2W4ZZ1G8D free), macOS (App Store id1453073206), website | `package.json` |

REA sessions used: MCP (inventory + main-process + renderer structure-only) and REA CLI 7.0.0 (`analyze-javascript-application`, complete semantics, 8 GB heap) after the MCP parent heap (2.1 GB) proved 108 bytes short for the full semantic graph.

**Artifacts produced**
- `/tmp/opencode/efo/rea-evidence-bundle-checkpoint.json` — MCP investigation checkpoint (80 MB)
- `/tmp/opencode/efo/rea-app-scope-evidence.json` — CLI complete Evidence, 110 MB, graph `jag_a120f495…` (10,501 nodes, 10,646 edges)
- `/tmp/opencode/efo/app-extracted/` — extracted ASAR tree

---

## 2. Technology stack

- **Electron 20.1.0** (Chromium 104, Node 16.17) — released Aug 2022, **EOL, no security patches since**.
- **No bundler, no transpiler:** `index.html` globs every `app/**/*.js` and injects them as `<script>` tags via `document.write` — all files deliberately share the *global scope* (comment in `main/index.js`: `main_window = null // global - no let!`).
- Renderer holds full Node.js access; main↔renderer communication goes through **`@electron/remote`**, not IPC.
- UI: Ant Design CSS (`antd.css`), chart.js 2.9.3, split.js, pretty-checkbox, custom dark mode.
- File parsing: textract, mammoth (docx), pdf-parse, node-exiftool (bundled **exiftool.exe for Windows only**), geolib + worldcities (GPS → city), chokidar (watchers).
- 78 MB of the 89 MB ASAR is `node_modules`; first-party code is ~1 MB / 185 JS files. Shipped dead code: `main/unused.js`, `app/unused/index.js`, `app/rules/unused.js`, `app/autostart/not-used.js`, plus two chart test pages (`test/*.html`).

**Snap packaging:** core22, strict confinement; plugs: `desktop, desktop-legacy, home, x11, wayland, unity7, browser-support, network, gsettings, audio-playback, pulseaudio, opengl, removable-media`; launcher `command.sh` execs the binary with `--no-sandbox`.

---

## 3. Application architecture

```
main/index.js (Electron main)
 ├─ BrowserWindow 600×800, loadFile('index.html')
 ├─ @electron/remote initialized + enabled for every window
 ├─ Tray + single-instance lock; 'close' → IPC 'app-close' → renderer → 'safe-close' → quit
 ├─ require('./iap')  → on snap/ms-store: hidden BrowserWindow loading qiplex.com IAP page
 └─ @aptabase/electron initialize("A-US-3189662264")

index.html (renderer)
 ├─ inline script: document.title = name + version (+ " - Free")
 ├─ inline script: globs app/**/*.js, document.write(<script src>) per file  ← all modules share global scope
 └─ app/** (185 files): feature modules as plain global-scope functions
```

**IPC surface (REA evidence, graph `jag_a120f495…`):** exactly one pair — `app-close` (main→renderer) and `safe-close` (renderer→main), used only for the two-step quit. Everything else (dialogs, paths, clipboard) goes through `@electron/remote` synchronous RPC. `main/preload.js` is the untouched Electron template (version display only); there is no `contextBridge`.

**Native addon:** one — `fsevents` (macOS watcher), inert on Linux.

---

## 4. Feature implementation (observed)

| Advertised feature | Implementation | Confidence |
|---|---|---|
| One-click organizing | `organize_for_sure()` in `app/organize/index.js`: iterate `db.dest` map, `copy_move()` per file, progress chart, then undo/history write. Move or copy per `db_conf.app.move`. | High (static) |
| Rules & custom rules | `app/rules/*`: conditions over Name / Type / Extension / Size / Path / Content / Tag / Photo / Audio / Date-Created / Modified / Accessed; AND/OR combination; regex; import/export | High |
| Content organizing | textract + mammoth + pdf-parse (`search_content` in rules) | High |
| Photos by country/date, EXIF | `app/exif/*` via bundled **exiftool.exe (Windows only)** + geolib/worldcities; GPS→country/city | High |
| Music by tags | exiftool audio branch | High |
| Auto organize | chokidar watchers + auto rules (`app/auto/*`), free tier capped | High |
| Subfolders / multi-level / templates | `app/custom-dir/convert/{date,content,file-name,batch}.js`, `multi_level_dirs` flags | High |
| Live preview | chart.js + preview settings | High |
| Tags support | `app/tags/tags.js` (reads macOS-style extended attrs via tags logic) | Medium |
| Always reversible | `app/undo/*` + text history logs in appData | High |
| Dark mode, external drives, batch | present | High |

**EXIF on Linux Snap: broken.** `exif_bin()` expects `bin/exiftool.pl/exiftool` on Linux, but the Snap ships only `bin/exiftool.win/exiftool.exe` (`app/exif/exif.js:57-59`). Photo-by-GPS/date organizing silently fails on Linux.

**Free tier:** `package.json` `free: true`, `free_files: 30`. Enforcement: `organize/index.js:14` — if `total > 30` in the folder, deny with an upgrade dialog; auto-organize stops after 30 files (`app/auto/free.js`, `app/auto/organize.js:32`). No directory whitelist in this build (`free_dirs()` body is dead code behind an early `return`).

---

## 5. Monetization (observed)

- **Channels:** Paddle checkout (vendor **35446**; EFO product IDs **786541 / 786542 / 786540** = 1-month / 1-year / lifetime), Microsoft Store, Mac App Store, Snap. Prices fetched from `https://checkout.paddle.com/api/2.0/prices?product_ids=…` (sandbox variants present behind `paddle_sandbox` flag). `paddle.js` loaded from Paddle CDN into the page at runtime.
- **Manual activation (website builds):** email + key → fetch `https://qiplex.com/api/a-pattern.js` (a JSONP-style `var =` file) → **fully client-side key check** in `verify_key()`.
- **Key algorithm (fully recovered, `new_key()`):** email → strip non-word chars → strip vowels → reverse → repeat ×10 → take 9 chars → interleave app-short (`e`,`f`,`o`) → uppercase → `Xxe-Yyf-Zzo-GGH` pattern. Legacy 15-char keys are also verified client-side. **Activation is client-side forgery-prone**; the server check (`verify_activation`) only runs on paid builds 2 s after start and *fails open* on network errors (`'ERRORS! Keep old activation'`).
- **Unlock state:** `base64(email|key)` written to `%APPDATA%/<Product>/gb` (`create_unlock_file`), plain `btoa`/`atob` — trivially forgeable; on read it simply flips `conf.free = false`.
- **Store builds** (this Snap is one): IAP opens a hidden `BrowserWindow` loading `https://qiplex.com/software/easy-file-organizer?ref=iap-snap-store`; Paddle.js runs inside the app page.
- **No auto-updater** (no electron-updater). Snap updates via snapd; other builds prompt "Get Full Version" via website links.

---

## 6. Privacy & network behavior (observed)

| Destination | Trigger | Payload |
|---|---|---|
| `us.aptabase.com` / `eu.aptabase.com` | every launch, install, organize, buy, activation | events via `@aptabase/electron` (app key `A-US-3189662264`): install source (ms/snap/mac store or website), buy funnel, IAP errors **with stack traces**, and **`activation - ok/fail` events carrying the email local-part + license key + key pattern** |
| `qiplex.com/api/license` (POST) | paid builds, 2 s after every start | email, license key, OS, store source |
| `qiplex.com/api/a-pattern.js` | manual activation | fetches key-pattern JSON |
| `checkout.paddle.com` + `cdn.paddle.com` | IAP price display / checkout | product IDs |
| Google Analytics | **removed** — `ga()` is an empty stub; old `UA-102605934-1` code remains commented out | nothing (no-op) |

**Privacy-relevant observations**
- The retired GA layer would have sent **full directory paths** (`ga_format_path` = basename + full path), the **OS username** (`ga_run_app_send_event`), file-group names, and error **stack traces**; its event-construction code still runs but the transport is a no-op.
- The active Aptabase layer still receives **license keys and email local-parts** on activation (comment says "dont collect ppi in ga" — only the domain is stripped).
- A pseudo machine-id `COMP_ID = 'app - efo - free - <timestamp> - <username>'` is written to `appData/<App>/ga` and used as the event label.

---

## 7. Security posture

| Check | Status |
|---|---|
| `nodeIntegration` | **true** — renderer has full Node.js |
| `contextIsolation` | **false** |
| `enableRemoteModule` / `@electron/remote` | **enabled for every window** |
| `webviewTag` | enabled |
| CSP | **none** in `index.html` |
| TLS validation | `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"` set in `app/_modules/activation/index.js` (`get_pattern`) — **disables certificate validation process-wide**, MITM-able activation |
| Electron version | 20.1.0 (2022, EOL, Chromium 104) |
| Snap sandbox | strict, but launched with `--no-sandbox` (`command.sh`) |
| IPC sender validation | none observed (single close channel, low risk) |
| Native addons | `fsevents` only (macOS) |

Because the renderer runs with full Node.js and no context isolation, any XSS — including content rendered from file metadata in the preview panes — yields arbitrary command execution with the user's privileges (Snap `home` + `removable-media` plugs). With `NODE_TLS_REJECT_UNAUTHORIZED=0`, the license POST and Paddle calls are MITM-able on hostile networks. Activation state is a base64 file and the key check is client-side, so premium can be forged without any server round-trip.

---

## 8. Findings ledger

| # | Finding | Type | Evidence |
|---|---|---|---|
| F1 | Legacy Electron window: nodeIntegration, no contextIsolation, remote enabled, webview tag | Security | `main/index.js`, REA main-scoped summary (ev_d012f1bc…), graph jag_a120f495… |
| F2 | Global TLS validation disabled during activation | Security | `app/_modules/activation/index.js:130` |
| F3 | Client-side license key algorithm (recoverable/forgable), server check fails open | Monetization | `app/_modules/activation/index.js:517-534`, `verify.js:57-61` |
| F4 | Telemetry: Aptabase US, events include license key + email local-part on activation, store source, IAP errors w/ stacks | Privacy | `main/index.js:169`, `app/_modules/analytics/index.js`, `activation/index.js:216-217` |
| F5 | Old GA layer stubbed to no-op; path/username/event code still executes locally | Privacy | `app/_main/analytics.js:1` |
| F6 | Free tier = 30 files per folder (hard client-side check), auto-organize stops after 30 | Monetization | `package.json`, `organize/index.js:14`, `app/auto/free.js` |
| F7 | EXIF features broken on Linux Snap (Windows-only exiftool binary shipped) | Bug | `app/exif/exif.js:57-65`, snap `bin/` |
| F8 | Electron 20.1.0 EOL runtime; runs `--no-sandbox` in Snap | Security | binary strings, `command.sh` |
| F9 | Organizing is plain `fs.rename`/`copy` moves with text-file undo/history in appData | Architecture | `app/organize/*`, `app/undo/*`, `app/history/save.js` |
| F10 | Dead code & test pages shipped (`unused.js`, `test/*.html`, inert `free_dirs`) | Hygiene | tree + REA inventory |

## 9. Unresolved / not observed

- **Runtime behavior was never executed** — all conclusions are static (REA inert-parse + source read). Static facts do not prove reachability or runtime enforcement.
- **node_modules internals** (78 MB, 3,309 files) were inventoried but not analyzed — dependency vulnerabilities not assessed.
- `index.html` and `test/*.html` inline scripts (3 bodies) were not analyzed by REA; one Electron-loading source remained partially examined per REA's coverage report.
- The server side (`qiplex.com/api/license`, `/api/a-pattern.js`) was not probed — server behavior unknown.
- Windows/macOS builds were not analyzed; per-store differences (receipt validation, StoreKit) are visible in code paths but unverified.

---

*Report generated from REA Evidence IDs ev_d6d4db0e… (inventory), ev_d012f1bc… (main-process summary), ev_2bbcbf96… / jag_a120f495… (application graph) and the CLI Evidence bundle at `/tmp/opencode/efo/rea-app-scope-evidence.json`.*
