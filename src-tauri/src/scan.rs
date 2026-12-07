use crate::fileinfo::{size_bucket, type_for_ext};
use crate::types::{FileInfo, GroupPairs, ProgressFn};
use chrono::{Datelike, TimeZone, Utc};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub files: Vec<FileInfo>,
    pub dirs: Vec<FileInfo>,
    pub errors: Vec<crate::types::OpError>,
}

fn times(md: &fs::Metadata) -> (f64, f64, f64) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mtime = md.mtime() as f64 * 1000.0 + md.mtime_nsec() as f64 / 1e6;
        let ctime = md.ctime() as f64 * 1000.0 + md.ctime_nsec() as f64 / 1e6;
        let atime = md.atime() as f64 * 1000.0 + md.atime_nsec() as f64 / 1e6;
        (mtime, ctime, atime)
    }
    #[cfg(not(unix))]
    {
        (
            ms(md.modified().unwrap_or(std::time::UNIX_EPOCH)),
            ms(md.created().unwrap_or(std::time::UNIX_EPOCH)),
            ms(md.accessed().unwrap_or(std::time::UNIX_EPOCH)),
        )
    }
}

fn file_info(full: &Path, dir: &Path, name: &str, ext: &str, md: &fs::Metadata, is_dir: bool) -> FileInfo {
    let (mtime, ctime, atime) = times(md);
    FileInfo {
        path: full.to_string_lossy().into_owned(),
        dir: dir.to_string_lossy().into_owned(),
        name: name.to_string(),
        ext: ext.to_string(),
        file_type: if is_dir { "folder".into() } else { type_for_ext(ext) },
        size: if is_dir { 0 } else { md.len() },
        mtime,
        ctime,
        atime,
        is_dir,
    }
}

/// Walk a directory tree. Symlinks are skipped (loop safety).
pub fn scan_dir(root: &str, recursive: bool, on_progress: ProgressFn) -> ScanResult {
    let mut out = ScanResult { files: Vec::new(), dirs: Vec::new(), errors: Vec::new() };
    walk(Path::new(root), recursive, &mut out, on_progress);
    out
}

fn walk(dir: &Path, recursive: bool, out: &mut ScanResult, on_progress: ProgressFn) {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) => {
            out.errors.push(crate::types::OpError { path: dir.to_string_lossy().into_owned(), error: e.to_string() });
            return;
        }
    };
    let mut since_report = 0usize;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let full: PathBuf = entry.path();
        let ft = match entry.file_type() {
            Ok(t) => t,
            Err(e) => {
                out.errors.push(crate::types::OpError { path: full.to_string_lossy().into_owned(), error: e.to_string() });
                continue;
            }
        };
        if ft.is_symlink() {
            continue;
        }
        let md = match entry.metadata() {
            Ok(m) => m,
            Err(e) => {
                out.errors.push(crate::types::OpError { path: full.to_string_lossy().into_owned(), error: e.to_string() });
                continue;
            }
        };
        if ft.is_dir() {
            out.dirs.push(file_info(&full, dir, &name, "", &md, true));
            if recursive {
                walk(&full, recursive, out, on_progress);
            }
        } else {
            let path = Path::new(&name);
            let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
            let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
            out.files.push(file_info(&full, dir, &stem, &ext, &md, false));
        }
        since_report += 1;
        if since_report >= 64 {
            since_report = 0;
            on_progress(out.files.len(), 0);
        }
    }
    on_progress(out.files.len(), 0);
}

fn date_bucket(ms: f64) -> String {
    let dt = Utc.timestamp_millis_opt(ms as i64).single().unwrap_or_else(|| Utc.timestamp_opt(0, 0).unwrap());
    format!("{}-{:02}", dt.year(), dt.month())
}

/// Group files by mode (type / ext / size / date).
pub fn group_files(files: &[FileInfo], mode: &str) -> GroupPairs {
    let mut groups: Vec<(String, Vec<FileInfo>)> = Vec::new();
    let mut push = |key: String, f: &FileInfo| {
        if let Some((_, v)) = groups.iter_mut().find(|(k, _)| *k == key) {
            v.push(f.clone());
        } else {
            groups.push((key, vec![f.clone()]));
        }
    };
    for f in files {
        match mode {
            "type" => push(f.file_type.clone(), f),
            "ext" => push(if f.ext.is_empty() { "no extension".into() } else { f.ext.to_uppercase() }, f),
            "size" => push(size_bucket(f.size), f),
            "date" => push(date_bucket(f.mtime), f),
            _ => {}
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fi(name: &str, ext: &str, size: u64, mtime: f64) -> FileInfo {
        FileInfo {
            path: format!("/t/{name}.{ext}"), dir: "/t".into(), name: name.into(), ext: ext.into(),
            file_type: type_for_ext(ext), size, mtime, ctime: mtime, atime: mtime, is_dir: false,
        }
    }

    #[test]
    fn groups_by_ext_case() {
        let files = vec![fi("a", "PDF", 1, 0.0), fi("b", "pdf", 2, 0.0)];
        let g = group_files(&files, "ext");
        assert_eq!(g.len(), 1);
        assert_eq!(g[0].0, "PDF");
        assert_eq!(g[0].1.len(), 2);
    }

    #[test]
    fn groups_by_utc_month() {
        // 2021-07-04T12:00:00Z
        let g = group_files(&[fi("a", "jpg", 1, 1_625_400_000_000.0)], "date");
        assert_eq!(g[0].0, "2021-07");
    }
}
