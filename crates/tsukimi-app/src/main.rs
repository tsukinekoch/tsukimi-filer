// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Tsukimi desktop app.
//!
//! Rule of the house: the UI thread never touches the disk. Every command
//! below is async and runs its file-system work on the blocking pool, so a
//! slow network drive or a huge folder can delay one tab's contents but
//! can never freeze the window or the other tabs.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::Serialize;
use tauri::{Manager, State};
use tsukimi_core::{Actor, DirSize, Engine, EntryInfo, JournalEntry, Scope};

struct AppState {
    engine: Arc<Engine>,
}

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
                let p = if sub.is_empty() { home.clone() } else { home.join(sub) };
                if p.is_dir() {
                    out.push(Place {
                        name: name.into(),
                        path: p,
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
async fn rename(state: State<'_, AppState>, path: PathBuf, new_name: String) -> CmdResult<JournalEntry> {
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
async fn mkdir(state: State<'_, AppState>, path: PathBuf) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.mkdir(&path, Actor::Human)).await
}

#[tauri::command]
async fn undo_last(state: State<'_, AppState>) -> CmdResult<JournalEntry> {
    blocking(&state, |e| e.undo_last(Actor::Human)).await
}

#[tauri::command]
async fn open_path(app: tauri::AppHandle, path: PathBuf) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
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
        })
        .collect()
}

#[cfg(not(windows))]
fn drives() -> Vec<Place> {
    vec![Place {
        name: "/".into(),
        path: "/".into(),
    }]
}

fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("TSUKIMI_DATA_DIR") {
        return d.into();
    }
    if let Some(d) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(d).join("tsukimi");
    }
    home_dir().unwrap_or_default().join(".local/share/tsukimi")
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let engine = Engine::open(&data_dir(), Scope::unrestricted())?;
            app.manage(AppState {
                engine: Arc::new(engine),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            places,
            list_dir,
            folder_size,
            trash,
            rename,
            mkdir,
            undo_last,
            open_path
        ])
        .run(tauri::generate_context!())
        .expect("failed to start Tsukimi");
}
