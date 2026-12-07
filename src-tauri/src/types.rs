use serde::{Deserialize, Serialize};

// Shared types for the engines. Field names follow the renderer's JSON.

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileInfo {
    pub path: String,
    pub dir: String,
    pub name: String,
    pub ext: String,
    #[serde(rename = "type")]
    pub file_type: String,
    pub size: u64,
    pub mtime: f64,
    pub ctime: f64,
    pub atime: f64,
    pub is_dir: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    #[serde(rename = "move")]
    pub move_files: bool,
    pub recursive: bool,
    pub same_name: String,
    pub preview_limit: i64,
    pub multi_level: bool,
    pub theme: String,
    pub autostart: bool,
    pub telemetry: bool,
    pub google_books_key: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            move_files: true,
            recursive: false,
            same_name: "suffix".into(),
            preview_limit: 100,
            multi_level: false,
            theme: "system".into(),
            autostart: false,
            telemetry: false,
            google_books_key: String::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpError {
    pub path: String,
    pub error: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizeResult {
    pub organized: u64,
    pub copied: u64,
    pub failed: Vec<OpError>,
    pub history_file: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub reverted: u64,
    pub failed: Vec<OpError>,
    pub removed_empty_dirs: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Progress {
    pub label: String,
    pub done: usize,
    pub total: usize,
}

/// Group maps travel as ordered pairs so the renderer can preserve insertion order.
pub type GroupPairs = Vec<(String, Vec<FileInfo>)>;

pub type ProgressFn<'a> = &'a (dyn Fn(usize, usize) + Send + Sync);

pub fn ms(t: std::time::SystemTime) -> f64 {
    t.duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}
