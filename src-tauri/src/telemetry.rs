use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

// Opt-in (default OFF), aggregate counts only, never paths or PII.

pub const EVENTS: &[&str] = &[
    "app-start",
    "organize-run",
    "organize-ok",
    "organize-failed",
    "undo-run",
    "undo-ok",
    "rule-added",
    "auto-started",
];

pub fn record(enabled: bool, log_file: &PathBuf, event: &str) {
    if !enabled || !EVENTS.contains(&event) {
        return;
    }
    let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = writeln!(f, "{ts} {event} 1");
    }
}
