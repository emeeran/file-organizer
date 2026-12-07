use crate::organize::{history_dir_for, OP_COPIED, OP_FAILED, OP_MOVED, OP_UNDONE};
use crate::types::{OpError, ProgressFn, UndoResult};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize)]
pub struct HistoryOp {
    pub kind: String,
    pub src: String,
    pub dest: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct ParsedHistory {
    pub ops: Vec<HistoryOp>,
    pub dirs: Vec<String>,
    pub undone: Vec<String>,
}

pub fn parse_history(content: &str) -> ParsedHistory {
    let mut out = ParsedHistory::default();
    for line in content.split('\n') {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        if let Some(rest) = t.strip_prefix("DIRS - ") {
            for d in rest.split('|') {
                if !d.is_empty() {
                    out.dirs.push(d.to_string());
                }
            }
            continue;
        }
        let Some(sp) = t.find(" - ") else { continue };
        let kind = &t[..sp];
        let rest = &t[sp + 3..];
        let Some(arrow) = rest.find(" -> ") else { continue };
        let a = &rest[..arrow];
        let b = &rest[arrow + 4..];
        if kind == OP_UNDONE {
            out.undone.push(a.to_string());
            out.ops.push(HistoryOp { kind: kind.into(), src: b.into(), dest: a.into(), error: None });
        } else if kind == OP_FAILED {
            match b.find(" - ") {
                Some(dash) => out.ops.push(HistoryOp {
                    kind: kind.into(),
                    src: a.into(),
                    dest: b[..dash].into(),
                    error: Some(b[dash + 3..].into()),
                }),
                None => out.ops.push(HistoryOp { kind: kind.into(), src: a.into(), dest: b.into(), error: None }),
            }
        } else {
            out.ops.push(HistoryOp { kind: kind.into(), src: a.into(), dest: b.into(), error: None });
        }
    }
    out
}

pub fn read_history_file(file: &str) -> Result<ParsedHistory, String> {
    let content = fs::read_to_string(file).map_err(|e| e.to_string())?;
    Ok(parse_history(&content))
}

/// Revert one history file: move back moved files, delete copied files.
pub fn undo_history_file(file: &str, on_progress: ProgressFn) -> Result<UndoResult, String> {
    let parsed = read_history_file(file)?;
    let mut result = UndoResult { reverted: 0, failed: Vec::new(), removed_empty_dirs: Vec::new() };
    let mut done_dest: Vec<String> = Vec::new();
    let mut seen = 0usize;
    let path = Path::new(file);

    for op in &parsed.ops {
        if op.kind != OP_MOVED && op.kind != OP_COPIED {
            continue;
        }
        if parsed.undone.contains(&op.dest) || done_dest.contains(&op.dest) {
            continue;
        }
        done_dest.push(op.dest.clone());
        match (|| -> Result<(), String> {
            if op.kind == OP_COPIED {
                fs::remove_file(&op.dest).map_err(|e| e.to_string())
            } else {
                if let Some(parent) = Path::new(&op.src).parent() {
                    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                fs::rename(&op.dest, &op.src).map_err(|e| e.to_string())
            }
        })() {
            Ok(()) => {
                let _ = append_line(path, &format!("{OP_UNDONE} - {} -> {}", op.dest, op.src));
                result.reverted += 1;
            }
            Err(error) => result.failed.push(OpError { path: op.dest.clone(), error }),
        }
        seen += 1;
        on_progress(seen, parsed.ops.len());
    }

    // remove now-empty app-created dirs (deepest first, never recursive delete)
    let mut ordered = parsed.dirs.clone();
    ordered.sort_by_key(|d| std::cmp::Reverse(d.len()));
    for dir in ordered {
        if fs::remove_dir(&dir).is_ok() {
            result.removed_empty_dirs.push(dir);
        }
    }
    Ok(result)
}

fn append_line(path: &Path, line: &str) -> Result<(), String> {
    use std::io::Write;
    let mut f = fs::OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

pub fn list_history(history_root: &Path, src_dir: &str) -> Vec<String> {
    let dir = history_dir_for(src_dir, history_root);
    let mut out: Vec<String> = match fs::read_dir(&dir) {
        Ok(entries) => entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().map(|x| x == "txt").unwrap_or(false))
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        Err(_) => Vec::new(),
    };
    out.sort();
    out.reverse();
    out
}

pub fn delete_history_file(file: &str) -> Result<(), String> {
    fs::remove_file(file).map_err(|e| e.to_string())
}

pub fn clear_history(history_root: &Path, dir_name: &str) -> Result<(), String> {
    let dir: PathBuf = history_dir_for(dir_name, history_root);
    fs::remove_dir_all(dir).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ops_dirs_and_failures() {
        let text = "# organize - /src - move\nORGANIZED - /src/a.txt -> /src/txt/a.txt\n\
                    COPIED - /src/b.txt -> /src/txt/b.txt\nSKIPPED - /src/c.txt -> /src/txt\n\
                    FAILED - /src/d.txt -> /src/txt/d.txt - denied\nDIRS - /src/txt|/src/txt/2021\n\
                    UNDONE - /src/txt/a.txt -> /src/a.txt\n";
        let h = parse_history(text);
        assert_eq!(h.ops.len(), 5);
        assert_eq!(h.dirs, vec!["/src/txt", "/src/txt/2021"]);
        assert_eq!(h.undone, vec!["/src/txt/a.txt"]);
        assert_eq!(h.ops[3].error.as_deref(), Some("denied"));
    }
}
