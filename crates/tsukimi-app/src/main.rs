// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Tsukimi desktop app.
//!
//! Rule of the house: the UI thread never touches the disk. Every command
//! below is async and runs its file-system work on the blocking pool, so a
//! slow network drive or a huge folder can delay one tab's contents but
//! can never freeze the window or the other tabs.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

mod clip;
mod shellmenu;
mod thumb;

use serde::Serialize;
use tauri::{Manager, State};
use tsukimi_core::{
    default_data_dir, Actor, Comparison, DirSize, Engine, EntryInfo, JournalEntry, Scope,
    SearchFilter, SearchResult, TransferItem, TransferMode, TransferReport,
};

struct AppState {
    engine: Arc<Engine>,
    /// Cancel flag of the search in progress. Starting a new search sets
    /// the old one, so fast typing never piles up disk walks.
    search_cancel: Mutex<Arc<AtomicBool>>,
    settings_path: PathBuf,
}

const SEARCH_LIMIT: usize = 5000;

type CmdResult<T> = Result<T, String>;

/// Run file-system work off the UI thread.
async fn blocking<T, F>(state: &State<'_, AppState>, f: F) -> CmdResult<T>
where
    T: Send + 'static,
    F: FnOnce(&Engine) -> tsukimi_core::Result<T> + Send + 'static,
{
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct Place {
    name: String,
    path: PathBuf,
    /// "folder" for the person's own folders, "drive" for drives/roots.
    kind: &'static str,
}

#[tauri::command]
async fn places() -> Vec<Place> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut out = Vec::new();
        if let Some(home) = home_dir() {
            for (name, sub) in [
                ("ホーム", ""),
                ("デスクトップ", "Desktop"),
                ("ダウンロード", "Downloads"),
                ("ドキュメント", "Documents"),
                ("ピクチャ", "Pictures"),
            ] {
                let p = if sub.is_empty() {
                    home.clone()
                } else {
                    home.join(sub)
                };
                if p.is_dir() {
                    out.push(Place {
                        name: name.into(),
                        path: p,
                        kind: "folder",
                    });
                }
            }
        }
        out.extend(drives());
        out
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn list_dir(state: State<'_, AppState>, path: PathBuf) -> CmdResult<Vec<EntryInfo>> {
    blocking(&state, move |e| e.list(&path)).await
}

#[tauri::command]
async fn folder_size(state: State<'_, AppState>, path: PathBuf) -> CmdResult<DirSize> {
    blocking(&state, move |e| e.size(&path)).await
}

#[tauri::command]
async fn trash(state: State<'_, AppState>, paths: Vec<PathBuf>) -> CmdResult<Vec<JournalEntry>> {
    blocking(&state, move |e| {
        paths.iter().map(|p| e.trash(p, Actor::Human)).collect()
    })
    .await
}

#[tauri::command]
async fn rename(
    state: State<'_, AppState>,
    path: PathBuf,
    new_name: String,
) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| {
        let to = path.with_file_name(&new_name);
        if Path::new(&new_name).components().count() != 1 {
            return Err(tsukimi_core::Error::InvalidPath(to));
        }
        e.move_path(&path, &to, Actor::Human)
    })
    .await
}

#[tauri::command]
async fn rename_batch(
    state: State<'_, AppState>,
    items: Vec<(PathBuf, String)>,
) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.rename_batch(&items, Actor::Human)).await
}

#[tauri::command]
async fn search(
    state: State<'_, AppState>,
    root: PathBuf,
    query: String,
    filter: Option<SearchFilter>,
) -> CmdResult<SearchResult> {
    let filter = filter.unwrap_or_default();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut cur) = state.search_cancel.lock() {
        cur.store(true, Ordering::Relaxed);
        *cur = cancel.clone();
    }
    blocking(&state, move |e| {
        e.search_with(&root, &query, &filter, SEARCH_LIMIT, &cancel)
    })
    .await
}

#[tauri::command]
async fn cancel_search(state: State<'_, AppState>) -> CmdResult<()> {
    if let Ok(cur) = state.search_cancel.lock() {
        cur.store(true, Ordering::Relaxed);
    }
    Ok(())
}

/// UI settings (sidebar, view mode, column widths…) as an opaque JSON
/// document. Kept next to the journal rather than in WebView storage so it
/// survives WebView resets and can be backed up with the rest.
#[tauri::command]
async fn load_settings(state: State<'_, AppState>) -> CmdResult<serde_json::Value> {
    let path = state.settings_path.clone();
    tauri::async_runtime::spawn_blocking(move || match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::Value::Null),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn save_settings(state: State<'_, AppState>, settings: serde_json::Value) -> CmdResult<()> {
    let path = state.settings_path.clone();
    tauri::async_runtime::spawn_blocking(move || {
        // Write to a temporary file and rename, so a crash mid-write can
        // never leave a half-written settings file.
        let tmp = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mkdir(state: State<'_, AppState>, path: PathBuf) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.mkdir(&path, Actor::Human)).await
}

#[tauri::command]
async fn mkdir_tree(
    state: State<'_, AppState>,
    base: PathBuf,
    inner: Vec<String>,
) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.mkdir_tree(&base, &inner, Actor::Human)).await
}

const COMPARE_LIMIT: usize = 5000;

#[tauri::command]
async fn compare(
    state: State<'_, AppState>,
    left: PathBuf,
    right: PathBuf,
) -> CmdResult<Comparison> {
    blocking(&state, move |e| {
        e.compare(&left, &right, COMPARE_LIMIT, &AtomicBool::new(false))
    })
    .await
}

#[tauri::command]
async fn longest_inside(state: State<'_, AppState>, paths: Vec<PathBuf>) -> CmdResult<Vec<usize>> {
    blocking(&state, move |e| {
        Ok(paths
            .iter()
            .map(|p| e.longest_inside(p).unwrap_or(0))
            .collect())
    })
    .await
}

/// Explorer's own menu for `paths` at the point (x, y) of the window
/// (CSS pixels). Returns whether something from it was run.
#[tauri::command]
async fn shell_menu(
    window: tauri::WebviewWindow,
    paths: Vec<PathBuf>,
    x: f64,
    y: f64,
    extended: bool,
) -> CmdResult<bool> {
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let pos = window.inner_position().map_err(|e| e.to_string())?;
    let (sx, sy) = (pos.x + (x * scale) as i32, pos.y + (y * scale) as i32);
    #[cfg(windows)]
    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as isize;
    #[cfg(not(windows))]
    let hwnd = 0isize;
    let (tx, rx) = std::sync::mpsc::channel();
    // The menu runs its own message loop on the window's thread.
    window
        .run_on_main_thread(move || {
            let _ = tx.send(shellmenu::show(hwnd, &paths, sx, sy, extended));
        })
        .map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv())
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?
}

/// Windows' thumbnail of a file as BMP bytes; empty when there is none
/// (no handler for the type, or not Windows).
#[tauri::command]
async fn thumbnail(path: PathBuf, size: u32) -> CmdResult<tauri::ipc::Response> {
    let size = size.clamp(16, 512);
    let bytes = tauri::async_runtime::spawn_blocking(move || thumb::thumbnail(&path, size))
        .await
        .map_err(|e| e.to_string())?
        .unwrap_or_default();
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn extract_all(
    state: State<'_, AppState>,
    zip: PathBuf,
    to: PathBuf,
) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.extract_all(&zip, &to, Actor::Human)).await
}

/// The latest `limit` changes (newest last), by the person and by agents.
#[tauri::command]
async fn history(state: State<'_, AppState>, limit: usize) -> CmdResult<Vec<JournalEntry>> {
    blocking(&state, move |e| {
        let h = e.history()?;
        let start = h.len().saturating_sub(limit);
        Ok(h[start..].to_vec())
    })
    .await
}

#[tauri::command]
async fn undo_entry(state: State<'_, AppState>, id: String) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.undo(&id, Actor::Human)).await
}

#[tauri::command]
async fn undo_last(state: State<'_, AppState>) -> CmdResult<JournalEntry> {
    blocking(&state, |e| e.undo_last(Actor::Human)).await
}

/// Let the person choose an image for the background. `None` when they
/// close the dialog without choosing.
#[tauri::command]
async fn pick_image(app: tauri::AppHandle) -> CmdResult<Option<PathBuf>> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("背景画像")
            .add_filter("画像", &["png", "jpg", "jpeg", "gif", "webp", "bmp"])
            .blocking_pick_file()
            .map(|p| p.into_path().map_err(|e| e.to_string()))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Copy or move items as one undoable step (a paste or a drop).
#[tauri::command]
async fn transfer(
    state: State<'_, AppState>,
    mode: TransferMode,
    items: Vec<TransferItem>,
) -> CmdResult<TransferReport> {
    blocking(&state, move |e| e.transfer(mode, &items, Actor::Human)).await
}

/// Look up several paths at once; `None` for a path that does not exist.
/// Used to find name clashes before a paste.
#[tauri::command]
async fn stat_many(
    state: State<'_, AppState>,
    paths: Vec<PathBuf>,
) -> CmdResult<Vec<Option<EntryInfo>>> {
    blocking(&state, move |e| {
        Ok(paths.iter().map(|p| e.stat(p).ok()).collect())
    })
    .await
}

#[tauri::command]
async fn clip_write(paths: Vec<PathBuf>, cut: bool) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || clip::write(&paths, cut))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clip_read() -> CmdResult<Option<clip::ClipFiles>> {
    tauri::async_runtime::spawn_blocking(clip::read)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clip_clear() -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(clip::clear)
        .await
        .map_err(|e| e.to_string())?
}

/// Start of a text file for the side panel; `None` when it is not text.
#[tauri::command]
async fn preview_text(path: PathBuf) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || tsukimi_core::read_text_preview(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn open_path(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    path: PathBuf,
) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    // A file inside a zip is unpacked to a scratch folder first.
    let path = if path.exists() {
        path
    } else {
        let scratch = std::env::temp_dir().join("tsukimi-open");
        blocking(&state, move |e| e.extract_for_open(&path, &scratch)).await?
    };
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| e.to_string())
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

#[cfg(windows)]
fn drives() -> Vec<Place> {
    (b'A'..=b'Z')
        .map(|c| format!("{}:\\", c as char))
        .filter(|d| Path::new(d).exists())
        .map(|d| Place {
            name: d.clone(),
            path: d.into(),
            kind: "drive",
        })
        .collect()
}

#[cfg(not(windows))]
fn drives() -> Vec<Place> {
    vec![Place {
        name: "/".into(),
        path: "/".into(),
        kind: "drive",
    }]
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = default_data_dir();
            let engine = Engine::open(&dir, Scope::unrestricted())?;
            app.manage(AppState {
                engine: Arc::new(engine),
                search_cancel: Mutex::new(Arc::new(AtomicBool::new(false))),
                settings_path: dir.join("settings.json"),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            places,
            list_dir,
            folder_size,
            trash,
            rename,
            rename_batch,
            search,
            cancel_search,
            load_settings,
            save_settings,
            mkdir,
            mkdir_tree,
            extract_all,
            longest_inside,
            shell_menu,
            thumbnail,
            compare,
            undo_last,
            history,
            undo_entry,
            open_path,
            pick_image,
            preview_text,
            transfer,
            stat_many,
            clip_write,
            clip_read,
            clip_clear
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Tsukimi");
}
