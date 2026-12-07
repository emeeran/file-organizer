use crate::types::AppSettings;
use std::fs;
use std::path::Path;

pub fn load(path: &Path) -> AppSettings {
    // serde fills missing keys from defaults and drops unknown ones (schema migration)
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, settings: &AppSettings) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    fs::write(path, serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_when_missing() {
        let s = load(Path::new("/nonexistent/settings.json"));
        assert!(s.move_files);
        assert_eq!(s.same_name, "suffix");
        assert_eq!(s.preview_limit, 100);
    }
}
