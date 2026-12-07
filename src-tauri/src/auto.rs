use crate::engine::{rule_ctx, Engine};
use crate::fileinfo::type_for_ext;
use crate::organize::organize_single;
use crate::rules::{match_rules, Rule, RulesConfig};
use crate::types::AppSettings;
use notify::{RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// Auto-organize: one watcher per enabled rule. New/changed files that match the
// rule's own rules are moved/copied to the rule destination (debounced).

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AutoRule {
    pub id: String,
    pub src: String,
    pub dest: String,
    pub rules: Vec<Rule>,
    pub on: bool,
}

#[derive(Clone)]
pub struct AutoDeps {
    pub resource_dir: PathBuf,
    pub settings: Arc<Mutex<AppSettings>>,
    pub engine: Arc<Engine>,
    pub history_file: PathBuf,
}

pub struct AutoOrganizer {
    watchers: Mutex<HashMap<String, notify::RecommendedWatcher>>,
    last_fire: Arc<Mutex<HashMap<String, Instant>>>,
}

impl Default for AutoOrganizer {
    fn default() -> Self {
        Self { watchers: Mutex::new(HashMap::new()), last_fire: Arc::new(Mutex::new(HashMap::new())) }
    }
}

impl AutoOrganizer {
    pub fn load(store: &Path) -> Vec<AutoRule> {
        fs::read_to_string(store)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    pub fn save(store: &Path, rules: &[AutoRule]) -> Result<(), String> {
        if let Some(dir) = store.parent() {
            fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        fs::write(store, serde_json::to_string_pretty(rules).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())
    }

    pub fn start(&self, rule: &AutoRule, deps: &AutoDeps) -> Result<(), String> {
        self.stop(&rule.id);
        let last_fire = Arc::clone(&self.last_fire);
        let rule = rule.clone();
        let rule_id = rule.id.clone();
        let src = rule.src.clone();
        let deps = deps.clone();
        let watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else { return };
            for path in event.paths {
                handle_path(&rule, &path, &deps, &last_fire);
            }
        })
        .map_err(|e| e.to_string())?;
        let mut watcher = watcher;
        watcher
            .watch(Path::new(&src), RecursiveMode::Recursive)
            .map_err(|e| format!("{src}: {e}"))?;
        self.watchers.lock().unwrap().insert(rule_id, watcher);
        Ok(())
    }

    pub fn stop(&self, id: &str) {
        // dropping the watcher unregisters it
        self.watchers.lock().unwrap().remove(id);
    }

    pub fn stop_all(&self) {
        self.watchers.lock().unwrap().clear();
    }
}

fn handle_path(rule: &AutoRule, path: &Path, deps: &AutoDeps, last_fire: &Mutex<HashMap<String, Instant>>) {
    let Some(name) = path.file_name().map(|s| s.to_string_lossy().into_owned()) else { return };
    if name.ends_with('~') || name.ends_with(".tmp") || name.ends_with(".part") {
        return;
    }
    let full = path.to_string_lossy().into_owned();
    {
        let mut last = last_fire.lock().unwrap();
        if last.get(&full).map(|t| t.elapsed() < Duration::from_millis(500)).unwrap_or(false) {
            return; // editor temp-file churn
        }
        last.insert(full.clone(), Instant::now());
    }
    // never re-organize files that live inside this rule's destination
    if !rule.dest.is_empty() && path.starts_with(Path::new(&rule.dest)) {
        return;
    }
    let Ok(md) = fs::metadata(path) else { return };
    if !md.is_file() {
        return;
    }
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
    let info = crate::types::FileInfo {
        path: full.clone(),
        dir: path.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        name: stem,
        ext: ext.clone(),
        file_type: type_for_ext(&ext),
        size: md.len(),
        mtime: crate::types::ms(md.modified().unwrap_or(std::time::UNIX_EPOCH)),
        ctime: crate::types::ms(md.created().unwrap_or(std::time::UNIX_EPOCH)),
        atime: crate::types::ms(md.accessed().unwrap_or(std::time::UNIX_EPOCH)),
        is_dir: false,
    };
    let cfg = RulesConfig {
        version: 1,
        combine: "or".into(),
        dirs_from_rules: false,
        rules: rule.rules.clone(),
    };
    let ctx = rule_ctx(&deps.engine, &deps.resource_dir);
    let found = match_rules(std::slice::from_ref(&info), &cfg, &ctx, &|_, _| {});
    let Some((_, hit)) = found.matched.first() else { return };
    if hit.dest.is_empty() {
        return;
    }
    let dest = Path::new(&hit.dest);
    let dest_dir = if dest.is_absolute() { dest.to_path_buf() } else { Path::new(&rule.dest).join(dest) };
    let settings = deps.settings.lock().unwrap().clone();
    let _ = organize_single(&info, &dest_dir, settings.move_files, &settings.same_name, &deps.history_file);
}
