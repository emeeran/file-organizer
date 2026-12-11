# Tauri build: frozen (2026-12-09)

This Rust/Tauri backend is **frozen**. Electron (`src/main`) is the supported build.

## State at freeze
- Version 0.3.2 plus native EXIF parsing (`nom-exif`) and the `{day}`/`{country}`/`{city}`
  template fixes (branch `native-exif`). 34 Rust unit tests passed at freeze.
- Linux `.deb` only; PDF text needs `poppler-utils` (`pdftotext`).

## Why
Every engine change had to be written twice (TS and Rust), the two had already
drifted in behaviour (file type in auto-organize, "created" date, sanitizing, PDF
extraction, auto-organize concurrency), and CI never tested the Rust side.

## Known unfixed issues (not ported)
The 2026-12-09 review found bugs in both engines; fixes land only in Electron
(TASKS.md M6). Rust-specific ones left in place:
- `organize.rs`: copy + overwrite onto the source file itself truncates it to 0 bytes.
- `history.rs`: undo is O(n²) (`Vec::contains`); undo overwrites a newer file at the source path.
- `proc.rs`: output over the byte cap kills the child, so long PDFs extract as "".
- `extract.rs`: DOCX text split mid-word; `rules.rs` recompiles regexes per file.

## API drift since the freeze
The Electron IPC changed after the freeze (2026-12-09 review fixes): grouping calls and
organize plans now refer to the main process's last scan by file path, and there are new
calls (`op:cancel`, `organize:preview`, `history:open`, `auto-event`). The shared renderer
uses them, so a Tauri build of the current renderer will not work until `src/tauri/bridge.ts`
and `lib.rs` are updated to match `src/preload/preload.ts`.

## Reviving it
Port the TASKS.md M6 fixes from `src/main`, add `cargo test` + clippy to CI, and add a
shared fixture suite asserting identical output from both engines before shipping again.
