use crate::rules::sanitize_segment;
use crate::types::{FileInfo, OpError, OrganizeResult, ProgressFn};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const OP_MOVED: &str = "ORGANIZED";
pub const OP_COPIED: &str = "COPIED";
pub const OP_FAILED: &str = "FAILED";
pub const OP_SKIPPED: &str = "SKIPPED";
pub const OP_UNDONE: &str = "UNDONE";

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizePlan {
    pub dest: String,
    pub files: Vec<FileInfo>,
}

/// Folder holding a source dir's run logs: keyed by its leaf name.
pub fn history_dir_for(src_dir: &str, history_root: &Path) -> PathBuf {
    let leaf = Path::new(src_dir)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let name = sanitize_segment(&leaf);
    history_root.join(if name.is_empty() { "disk" } else { &name })
}

pub fn history_file_for(src_dir: &str, history_root: &Path) -> PathBuf {
    let stamp = chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S").to_string();
    history_dir_for(src_dir, history_root).join(format!("{stamp}.txt"))
}

fn exists(p: &Path) -> bool {
    p.exists()
}

/// Resolve a collision according to policy; None = keep policy skips the file.
pub fn resolve_collision(dir: &Path, file_name: &str, policy: &str) -> Option<PathBuf> {
    let target = dir.join(file_name);
    if !exists(&target) {
        return Some(target);
    }
    if policy == "overwrite" {
        return Some(target);
    }
    if policy == "keep" {
        return None;
    }
    let path = Path::new(file_name);
    let ext = path.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    let base = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| file_name.into());
    for i in 1..10_000 {
        let candidate = dir.join(format!("{base} ({i}){ext}"));
        if !exists(&candidate) {
            return Some(candidate);
        }
    }
    None
}

fn move_file(src: &Path, dest: &Path) -> std::io::Result<()> {
    match fs::rename(src, dest) {
        Ok(()) => Ok(()),
        Err(e) => {
            let exdev = e.raw_os_error() == Some(18)
                || e.raw_os_error() == Some(17)
                || e.kind() == std::io::ErrorKind::CrossesDevices;
            if exdev {
                fs::copy(src, dest)?;
                fs::remove_file(src)
            } else {
                Err(e)
            }
        }
    }
}

fn append(path: &Path, line: &str) -> Result<(), String> {
    let mut f = OpenOptions::new().create(true).append(true).open(path).map_err(|e| e.to_string())?;
    writeln!(f, "{line}").map_err(|e| e.to_string())
}

pub fn organize(src_dir: &str, plan: &[OrganizePlan], move_files: bool, same_name: &str, history_root: &Path, on_progress: ProgressFn) -> Result<OrganizeResult, String> {
    let history_file = history_file_for(src_dir, history_root);
    if let Some(dir) = history_file.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(&history_file, format!("# organize - {src_dir} - {}\n", if move_files { "move" } else { "copy" }))
        .map_err(|e| e.to_string())?;

    let mut result = OrganizeResult { organized: 0, copied: 0, failed: Vec::new(), history_file: history_file.to_string_lossy().into_owned() };
    let mut created_dirs: Vec<String> = Vec::new();
    let verb = if move_files { OP_MOVED } else { OP_COPIED };
    let total: usize = plan.iter().map(|g| if g.dest.is_empty() { 0 } else { g.files.len() }).sum();
    let mut done = 0usize;
    let src = Path::new(src_dir);

    for group in plan {
        if group.dest.is_empty() {
            continue;
        }
        let dest_dir = PathBuf::from(&group.dest);
        for f in &group.files {
            let file_path = Path::new(&f.path);
            let op = (|| -> Result<String, String> {
                // record dirs this run creates (leaf + missing parents), bounded at src_dir
                let mut probe = dest_dir.clone();
                while !(probe.as_path() == src || src.starts_with(&probe)) && probe.parent().map(|p| p != probe).unwrap_or(false) {
                    if exists(&probe) {
                        break;
                    }
                    let s = probe.to_string_lossy().into_owned();
                    if !created_dirs.contains(&s) {
                        created_dirs.push(s);
                    }
                    probe = probe.parent().unwrap().to_path_buf();
                }
                fs::create_dir_all(&dest_dir).map_err(|e| e.to_string())?;
                let ds = dest_dir.to_string_lossy().into_owned();
                if !created_dirs.contains(&ds) {
                    created_dirs.push(ds);
                }
                let file_name = file_path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
                let Some(target) = resolve_collision(&dest_dir, &file_name, same_name) else {
                    return Ok(format!("{OP_SKIPPED} - {} -> {}", f.path, group.dest));
                };
                if move_files {
                    move_file(file_path, &target).map_err(|e| e.to_string())?;
                } else {
                    fs::copy(file_path, &target).map_err(|e| e.to_string())?;
                }
                Ok(format!("{verb} - {} -> {}", f.path, target.to_string_lossy()))
            })();

            match op {
                Ok(line) => {
                    let _ = append(&history_file, &line);
                    if line.starts_with(OP_SKIPPED) {
                        // skipped files are not counted
                    } else if move_files {
                        result.organized += 1;
                    } else {
                        result.copied += 1;
                    }
                }
                Err(error) => {
                    result.failed.push(OpError { path: f.path.clone(), error: error.clone() });
                    let _ = append(&history_file, &format!("{OP_FAILED} - {} -> {} - {error}", f.path, group.dest));
                }
            }
            done += 1;
            on_progress(done, total);
        }
    }

    let _ = append(&history_file, &format!("DIRS - {}", created_dirs.join("|")));
    Ok(result)
}

/// Organize a single file (auto-organize path).
pub fn organize_single(f: &FileInfo, dest_dir: &Path, move_files: bool, same_name: &str, history_file: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(dest_dir).map_err(|e| e.to_string())?;
    let file_name = Path::new(&f.path).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    let Some(target) = resolve_collision(dest_dir, &file_name, same_name) else {
        return Err("exists (keep policy)".into());
    };
    if move_files {
        move_file(Path::new(&f.path), &target).map_err(|e| e.to_string())?;
    } else {
        fs::copy(&f.path, &target).map_err(|e| e.to_string())?;
    }
    let verb = if move_files { OP_MOVED } else { OP_COPIED };
    append(history_file, &format!("{verb} - {} -> {}", f.path, target.to_string_lossy()))
        .map_err(|e| e.to_string())?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collision_policies() {
        let dir = std::env::temp_dir().join(format!("fo-col-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.txt"), b"x").unwrap();
        assert_eq!(resolve_collision(&dir, "a.txt", "keep"), None);
        assert_eq!(resolve_collision(&dir, "a.txt", "overwrite"), Some(dir.join("a.txt")));
        assert_eq!(resolve_collision(&dir, "a.txt", "suffix"), Some(dir.join("a (1).txt")));
        assert_eq!(resolve_collision(&dir, "b.txt", "keep"), Some(dir.join("b.txt")));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn history_paths_are_sanitized() {
        let root = Path::new("/hist");
        let dir = history_dir_for("/mnt/a:b", root);
        assert_eq!(dir, Path::new("/hist/a-b"));
        let file = history_file_for("/mnt/a:b", root);
        assert!(file.to_string_lossy().ends_with(".txt"));
    }
}
