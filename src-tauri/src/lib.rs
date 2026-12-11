mod auto;
mod catalog;
mod ebook;
mod engine;
mod exif;
mod extract;
mod fileinfo;
mod genres;
mod history;
mod organize;
mod proc;
mod rules;
mod scan;
mod settings;
mod tags;
mod telemetry;
mod types;

use auto::{AutoDeps, AutoOrganizer, AutoRule};
use engine::{rule_ctx, Engine};
use history::ParsedHistory;
use rules::{MatchResult, RulesConfig};
use serde::Serialize;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};
use types::{AppSettings, FileInfo, GroupPairs, OrganizeResult, Progress, UndoResult};

pub struct AppState {
    engine: Arc<Engine>,
    data_dir: PathBuf,
    resource_dir: PathBuf,
    settings: Arc<Mutex<AppSettings>>,
    auto: AutoOrganizer,
    auto_history: PathBuf,
    force_close: AtomicBool,
}

fn history_root(state: &AppState) -> PathBuf {
    state.data_dir.join("history")
}

fn settings_file(state: &AppState) -> PathBuf {
    state.data_dir.join("settings.json")
}

fn rules_file(state: &AppState) -> PathBuf {
    state.data_dir.join("rules.json")
}

fn auto_rules_file(state: &AppState) -> PathBuf {
    state.data_dir.join("auto-rules.json")
}

fn event_log(state: &AppState) -> PathBuf {
    state.data_dir.join("events.log")
}

fn record(state: &AppState, event: &str) {
    let enabled = state.settings.lock().unwrap().telemetry;
    telemetry::record(enabled, &event_log(state), event);
}

fn report(app: &AppHandle, label: &str, done: usize, total: usize) {
    let _ = app.emit("progress", Progress { label: label.to_string(), done, total });
}

fn apply_autostart(app: &AppHandle, enabled: bool) {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    let _ = if enabled { manager.enable() } else { manager.disable() };
}

fn pairs_from_groups(files: &[FileInfo], keys: impl IntoIterator<Item = String>) -> GroupPairs {
    let mut groups: GroupPairs = Vec::new();
    for (f, key) in files.iter().zip(keys) {
        if let Some((_, v)) = groups.iter_mut().find(|(k, _)| *k == key) {
            v.push(f.clone());
        } else {
            groups.push((key, vec![f.clone()]));
        }
    }
    groups
}

// ---------- settings + directories ----------

#[tauri::command]
fn settings_get(state: State<'_, AppState>) -> AppSettings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn settings_set(app: AppHandle, state: State<'_, AppState>, settings: AppSettings) -> Result<(), String> {
    settings::save(&settings_file(&state), &settings)?;
    *state.settings.lock().unwrap() = settings.clone();
    apply_autostart(&app, settings.autostart);
    Ok(())
}

#[tauri::command]
async fn dirs_pick(app: AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog().file().pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    tauri::async_runtime::spawn_blocking(move || {
        rx.recv().ok().flatten().and_then(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .ok()
    .flatten()
}

#[tauri::command]
fn dirs_quick() -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut push = |name: &str, dir: Option<PathBuf>| {
        if let Some(dir) = dir {
            out.push((name.to_string(), dir.to_string_lossy().into_owned()));
        }
    };
    push("home", dirs::home_dir());
    push("desktop", dirs::desktop_dir());
    push("documents", dirs::document_dir());
    push("downloads", dirs::download_dir());
    push("pictures", dirs::picture_dir());
    push("music", dirs::audio_dir());
    push("videos", dirs::video_dir());
    out
}

// ---------- scanning + grouping ----------

#[tauri::command]
async fn scan(app: AppHandle, dir: String, recursive: bool) -> scan::ScanResult {
    scan::scan_dir(&dir, recursive, &|found, _| report(&app, "Scanning", found, 0))
}

#[tauri::command]
fn group(mode: String, files: Vec<FileInfo>) -> GroupPairs {
    scan::group_files(&files, &mode)
}

#[tauri::command]
fn rules_get(state: State<'_, AppState>) -> RulesConfig {
    fs::read_to_string(rules_file(&state))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

#[tauri::command]
fn rules_set(state: State<'_, AppState>, cfg: RulesConfig) -> Result<(), String> {
    fs::create_dir_all(&state.data_dir).map_err(|e| e.to_string())?;
    fs::write(rules_file(&state), serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn rules_match(app: AppHandle, state: State<'_, AppState>, files: Vec<FileInfo>, cfg: RulesConfig) -> Result<MatchResult, String> {
    let ctx = rule_ctx(&state.engine, &state.resource_dir);
    Ok(rules::match_rules(&files, &cfg, &ctx, &|done, total| report(&app, "Checking rules", done, total)))
}

#[tauri::command]
async fn content_contains(state: State<'_, AppState>, f: FileInfo, needle: String) -> Result<bool, String> {
    if needle.is_empty() {
        return Ok(false);
    }
    Ok(state.engine.content(&f).to_lowercase().contains(&needle.to_lowercase()))
}

#[tauri::command]
async fn content_group(app: AppHandle, state: State<'_, AppState>, files: Vec<FileInfo>) -> Result<GroupPairs, String> {
    let mut keys = Vec::with_capacity(files.len());
    for (i, f) in files.iter().enumerate() {
        keys.push(extract::content_group(&state.engine.content(f), &f.ext));
        report(&app, "Reading content", i + 1, files.len());
    }
    Ok(pairs_from_groups(&files, keys))
}

#[tauri::command]
async fn exif_photo_group(app: AppHandle, state: State<'_, AppState>, mode: String, files: Vec<FileInfo>) -> Result<GroupPairs, String> {
    let mut keys = Vec::with_capacity(files.len());
    for (i, f) in files.iter().enumerate() {
        let data = state.engine.exif(&state.resource_dir, f);
        keys.push(exif::photo_group(data.as_ref(), &mode));
        report(&app, "Reading photo dates", i + 1, files.len());
    }
    Ok(pairs_from_groups(&files, keys))
}

#[tauri::command]
async fn exif_audio_group(app: AppHandle, state: State<'_, AppState>, mode: String, files: Vec<FileInfo>) -> Result<GroupPairs, String> {
    let mut keys = Vec::with_capacity(files.len());
    for (i, f) in files.iter().enumerate() {
        let data = state.engine.exif(&state.resource_dir, f);
        keys.push(exif::audio_group(data.as_ref(), &mode));
        report(&app, "Reading audio tags", i + 1, files.len());
    }
    Ok(pairs_from_groups(&files, keys))
}

#[tauri::command]
async fn tags_group(app: AppHandle, files: Vec<FileInfo>) -> GroupPairs {
    let mut keys = Vec::with_capacity(files.len());
    for (i, f) in files.iter().enumerate() {
        keys.push(tags::tags_group(f));
        report(&app, "Reading tags", i + 1, files.len());
    }
    pairs_from_groups(&files, keys)
}

#[tauri::command]
async fn ebook_group(app: AppHandle, state: State<'_, AppState>, mode: String, files: Vec<FileInfo>) -> Result<GroupPairs, String> {
    let google_key = state.settings.lock().unwrap().google_books_key.clone();
    Ok(ebook::group_ebooks(
        &files,
        &mode,
        &state.engine,
        &google_key,
        &|done, total| report(&app, "Reading book details", done, total),
    ))
}

// ---------- organize + history ----------

#[tauri::command]
async fn organize(app: AppHandle, state: State<'_, AppState>, src_dir: String, plan: Vec<organize::OrganizePlan>) -> Result<OrganizeResult, String> {
    let (move_files, same_name) = {
        let s = state.settings.lock().unwrap();
        (s.move_files, s.same_name.clone())
    };
    let result = organize::organize(
        &src_dir,
        &plan,
        move_files,
        &same_name,
        &history_root(&state),
        &|done, total| report(&app, "Organizing", done, total),
    )?;
    record(&state, "organize-run");
    record(&state, if result.failed.is_empty() { "organize-ok" } else { "organize-failed" });
    Ok(result)
}

#[tauri::command]
fn history_list(state: State<'_, AppState>, dir_name: String) -> Vec<String> {
    history::list_history(&history_root(&state), &dir_name)
}

#[tauri::command]
fn history_read(file: String) -> Result<ParsedHistory, String> {
    history::read_history_file(&file)
}

#[tauri::command]
async fn history_undo(app: AppHandle, state: State<'_, AppState>, file: String) -> Result<UndoResult, String> {
    let result = history::undo_history_file(&file, &|done, total| report(&app, "Undoing", done, total))?;
    record(&state, "undo-run");
    record(&state, "undo-ok");
    Ok(result)
}

#[tauri::command]
fn history_delete(file: String) -> Result<(), String> {
    history::delete_history_file(&file)
}

#[tauri::command]
fn history_clear(state: State<'_, AppState>, dir_name: String) -> Result<(), String> {
    history::clear_history(&history_root(&state), &dir_name)
}

// ---------- auto organize ----------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoInfo {
    rules: Vec<AutoRule>,
    exif_available: bool,
}

#[tauri::command]
fn auto_get(state: State<'_, AppState>) -> AutoInfo {
    AutoInfo {
        rules: AutoOrganizer::load(&auto_rules_file(&state)),
        // photo/video metadata is parsed natively, so EXIF is always readable
        exif_available: true,
    }
}

#[tauri::command]
fn auto_set(state: State<'_, AppState>, rules: Vec<AutoRule>) -> Result<bool, String> {
    AutoOrganizer::save(&auto_rules_file(&state), &rules)?;
    state.auto.stop_all();
    let deps = AutoDeps {
        resource_dir: state.resource_dir.clone(),
        settings: Arc::clone(&state.settings),
        engine: Arc::clone(&state.engine),
        history_file: state.auto_history.clone(),
    };
    for rule in rules.iter().filter(|r| r.on) {
        state.auto.start(rule, &deps)?;
        record(&state, "auto-started");
    }
    Ok(true)
}

#[tauri::command]
fn telemetry_set(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    {
        let mut settings = state.settings.lock().unwrap();
        settings.telemetry = on;
        settings::save(&settings_file(&state), &settings)?;
    }
    Ok(())
}

#[tauri::command]
fn app_safe_close(app: AppHandle, state: State<'_, AppState>) {
    state.force_close.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}

// ---------- setup ----------

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut builder = TrayIconBuilder::new()
        .menu(&menu)
        .show_menu_on_left_click(false)
        .tooltip("File Organizer")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "quit" => {
                app.state::<AppState>().force_close.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, None))
        .setup(|app| {
            let data_dir = dirs::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("File Organizer");
            let _ = fs::create_dir_all(&data_dir);
            let history_root = data_dir.join("history");
            let _ = fs::create_dir_all(&history_root);
            let auto_history = history_root.join("auto").join("auto-organize.txt");
            if let Some(dir) = auto_history.parent() {
                let _ = fs::create_dir_all(dir);
            }

            let settings = Arc::new(Mutex::new(settings::load(&data_dir.join("settings.json"))));
            let resource_dir = app.path().resource_dir().unwrap_or_default();
            let engine = Arc::new(Engine::new(data_dir.join("catalog-cache.json")));

            apply_autostart(app.handle(), settings.lock().unwrap().autostart);
            telemetry::record(
                settings.lock().unwrap().telemetry,
                &data_dir.join("events.log"),
                "app-start",
            );

            app.manage(AppState {
                engine: Arc::clone(&engine),
                data_dir: data_dir.clone(),
                resource_dir: resource_dir.clone(),
                settings: Arc::clone(&settings),
                auto: AutoOrganizer::default(),
                auto_history: auto_history.clone(),
                force_close: AtomicBool::new(false),
            });

            let _ = build_tray(app);

            // resume watchers for enabled auto rules
            let rules = AutoOrganizer::load(&data_dir.join("auto-rules.json"));
            if !rules.is_empty() {
                let deps = AutoDeps {
                    resource_dir,
                    settings,
                    engine,
                    history_file: auto_history,
                };
                let state = app.state::<AppState>();
                for rule in rules.iter().filter(|r| r.on) {
                    let _ = state.auto.start(rule, &deps);
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let state = window.app_handle().state::<AppState>();
                if !state.force_close.load(Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("app-close", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            settings_get,
            settings_set,
            dirs_pick,
            dirs_quick,
            scan,
            group,
            rules_get,
            rules_set,
            rules_match,
            content_contains,
            content_group,
            exif_photo_group,
            exif_audio_group,
            tags_group,
            ebook_group,
            organize,
            history_list,
            history_read,
            history_undo,
            history_delete,
            history_clear,
            auto_get,
            auto_set,
            telemetry_set,
            app_safe_close,
        ])
        .run(tauri::generate_context!())
        .expect("error while running File Organizer");
}
