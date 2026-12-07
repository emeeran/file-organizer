use crate::catalog::{BookRecord, Catalog};
use crate::rules::{ContentFn, ExifFn, RuleCtx, TagsFn};
use crate::types::FileInfo;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

/// Shared, stateful engines: catalog cache plus per-run metadata caches.
/// The caches are keyed by path + mtime so edits invalidate them, like the
/// reference app's memory caches.
pub struct Engine {
    pub catalog: Catalog,
    pub pdf_lock: Mutex<()>,
    pub resolved: Mutex<HashMap<PathBuf, (f64, bool, BookRecord)>>,
    exif_cache: Mutex<HashMap<PathBuf, (f64, Option<Value>)>>,
    content_cache: Mutex<HashMap<PathBuf, (f64, String)>>,
}

impl Engine {
    pub fn new(cache_file: PathBuf) -> Self {
        Self {
            catalog: Catalog::new(cache_file),
            pdf_lock: Mutex::new(()),
            resolved: Mutex::new(HashMap::new()),
            exif_cache: Mutex::new(HashMap::new()),
            content_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn exif(&self, resource_dir: &Path, f: &FileInfo) -> Option<Value> {
        if f.is_dir {
            return None;
        }
        let key = PathBuf::from(&f.path);
        if let Some((mtime, data)) = self.exif_cache.lock().unwrap().get(&key) {
            if *mtime == f.mtime {
                return data.clone();
            }
        }
        let data = crate::exif::read_exif(resource_dir, f);
        self.exif_cache.lock().unwrap().insert(key, (f.mtime, data.clone()));
        data
    }

    pub fn content(&self, f: &FileInfo) -> String {
        let key = PathBuf::from(&f.path);
        if let Some((mtime, text)) = self.content_cache.lock().unwrap().get(&key) {
            if *mtime == f.mtime {
                return text.clone();
            }
        }
        let text = crate::extract::extract_text(f);
        self.content_cache.lock().unwrap().insert(key, (f.mtime, text.clone()));
        text
    }
}

/// Rule evaluator context backed by the engine caches and the system tag reader.
pub fn rule_ctx(engine: &Arc<Engine>, resource_dir: &Path) -> RuleCtx {
    let exif_engine = Arc::clone(engine);
    let exif_dir = resource_dir.to_path_buf();
    let content_engine = Arc::clone(engine);
    let tags: TagsFn = Arc::new(|f: &FileInfo| crate::tags::read_tags(f));
    let exif: ExifFn = Arc::new(move |f: &FileInfo| exif_engine.exif(&exif_dir, f));
    let content: ContentFn = Arc::new(move |f: &FileInfo| content_engine.content(f));
    RuleCtx { content: Some(content), tags: Some(tags), exif: Some(exif), now: None }
}
