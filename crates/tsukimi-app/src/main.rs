// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Tsukimi desktop app.
//!
//! Rule of the house: the UI thread never touches the disk. Every command
//! below is async and runs its file-system work on the blocking pool, so a
//! slow network drive or a huge folder can delay one tab's contents but
//! can never freeze the window or the other tabs.

mod ai_clients;
mod stall;
mod clipboard;
mod jobs;
mod shell_menu;
mod recycle;
mod shortcut;
mod thumbs;
mod defaults;
mod windows_mgr;
mod update;
mod watch;
mod winplaces;
mod elevated;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Manager, State};
use tsukimi_core::{
    default_data_dir, Actor, Conflict, DirSize, Engine, EntryInfo, JournalEntry, Plan, Scope, SearchResult, TransferMode,
};

use clipboard::{Clipboard, FileClip};
use jobs::Jobs;

struct AppState {
    engine: Arc<Engine>,
    /// Cancel flag of the search in progress. Starting a new search sets
    /// the old one, so fast typing never piles up disk walks.
    search_cancel: Mutex<std::collections::HashMap<String, Arc<AtomicBool>>>,
    settings_path: PathBuf,
    jobs: Arc<Jobs>,
    clipboard: Clipboard,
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
    /// "folder" for the person's own folders, "drive" for drives/roots,
    /// "network" and "recent" for those lists.
    kind: &'static str,
    /// For drives: "fixed", "removable", "network", "cdrom", "other".
    #[serde(skip_serializing_if = "Option::is_none")]
    drive_type: Option<&'static str>,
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
                        kind: "folder",
                        drive_type: None,
                    });
                }
            }
        }
        if cfg!(windows) {
            out.push(Place { name: "最近使ったファイル".into(), path: winplaces::RECENT.into(), kind: "recent", drive_type: None });
        }
        out.extend(winplaces::drives().into_iter().map(|d| Place {
            name: d.name,
            path: d.path,
            kind: "drive",
            drive_type: Some(d.drive_type),
        }));
        if cfg!(windows) {
            out.push(Place { name: "ネットワーク".into(), path: winplaces::NETWORK.into(), kind: "network", drive_type: None });
        }
        out
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn list_dir(state: State<'_, AppState>, path: PathBuf) -> CmdResult<Vec<EntryInfo>> {
    // Lists that are not folders on disk.
    let s = path.to_string_lossy().into_owned();
    let virtual_dir = |paths: Vec<PathBuf>| -> Vec<EntryInfo> {
        paths
            .into_iter()
            .map(|p| EntryInfo {
                name: p.to_string_lossy().trim_start_matches('\\').rsplit('\\').next().unwrap_or_default().to_string(),
                path: p,
                kind: tsukimi_core::EntryKind::Dir,
                size: None,
                modified_unix_ms: None,
                created_unix_ms: None,
                hidden: false,
                cloud: None,
            })
            .collect()
    };
    if s == winplaces::NETWORK {
        return tauri::async_runtime::spawn_blocking(move || virtual_dir(winplaces::servers().into_iter().map(PathBuf::from).collect()))
            .await
            .map_err(|e| e.to_string());
    }
    if s == winplaces::RECENT {
        return tauri::async_runtime::spawn_blocking(|| {
            winplaces::recent(150)
                .iter()
                .map(|p| tsukimi_core::entry_info(p))
                .filter(|e| e.kind == tsukimi_core::EntryKind::File)
                .collect()
        })
        .await
        .map_err(|e| e.to_string());
    }
    if winplaces::is_server(&s) {
        return tauri::async_runtime::spawn_blocking(move || winplaces::shares(s.trim_end_matches('\\')))
            .await
            .map_err(|e| e.to_string())?
            .map(|v| virtual_dir(v.into_iter().map(PathBuf::from).collect()))
            .map_err(|e| format!("共有フォルダを読めなかった: {e}"));
    }
    blocking(&state, move |e| e.list(&path)).await
}

#[tauri::command]
async fn drive_space(path: PathBuf) -> Option<winplaces::Space> {
    tauri::async_runtime::spawn_blocking(move || winplaces::space(&path)).await.ok().flatten()
}

/// Retry an operation that was refused for lack of rights, through
/// Windows (it asks for administrator permission).
#[tauri::command]
async fn elevated_op(window: tauri::WebviewWindow, op: elevated::Op) -> CmdResult<bool> {
    #[cfg(windows)]
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let hwnd = {
        let _ = window;
        0
    };
    tauri::async_runtime::spawn_blocking(move || elevated::run(op, hwnd)).await.map_err(|e| e.to_string())?
}

/// Windows' "Map network drive" dialog.
#[tauri::command]
async fn map_drive(window: tauri::WebviewWindow) -> bool {
    #[cfg(windows)]
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let hwnd = {
        let _ = window;
        0
    };
    tauri::async_runtime::spawn_blocking(move || winplaces::map_drive(hwnd)).await.unwrap_or(false)
}

#[tauri::command]
async fn disconnect_drive(path: String) -> CmdResult<()> {
    tauri::async_runtime::spawn_blocking(move || winplaces::disconnect(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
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
async fn rename_batch(
    state: State<'_, AppState>,
    items: Vec<(PathBuf, String)>,
) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.rename_batch(&items, Actor::Human)).await
}

#[tauri::command]
async fn search(
    window: tauri::Window,
    state: State<'_, AppState>,
    root: PathBuf,
    query: String,
    offset_min: Option<i64>,
) -> CmdResult<SearchResult> {
    // One search at a time per window: a newer one stops the older one.
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut map) = state.search_cancel.lock() {
        if let Some(old) = map.insert(window.label().to_owned(), cancel.clone()) {
            old.store(true, Ordering::Relaxed);
        }
    }
    blocking(&state, move |e| e.search_local(&root, &query, SEARCH_LIMIT, offset_min.unwrap_or(0), &cancel)).await
}

#[tauri::command]
async fn cancel_search(window: tauri::Window, state: State<'_, AppState>) -> CmdResult<()> {
    if let Ok(map) = state.search_cancel.lock() {
        if let Some(c) = map.get(window.label()) {
            c.store(true, Ordering::Relaxed);
        }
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
        backup_sidebar(&path, &settings);
        let bytes = serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Keep the sidebar as it was before each change, so registrations lost
/// by a mistake (or a bug) can be brought back. The newest 30 are kept.
fn backup_sidebar(path: &Path, next: &serde_json::Value) {
    let Ok(bytes) = std::fs::read(path) else { return };
    let Ok(old) = serde_json::from_slice::<serde_json::Value>(&bytes) else { return };
    let part = |v: &serde_json::Value| (v.get("sidebar").cloned(), v.get("sidebarLoose").cloned());
    let (sidebar, loose) = part(&old);
    if sidebar.is_none() || part(&old) == part(next) {
        return;
    }
    let dir = sidebar_backup_dir(path);
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let body = serde_json::json!({ "sidebar": sidebar, "sidebarLoose": loose });
    let _ = std::fs::write(dir.join(format!("{ms}.json")), body.to_string());
    let mut all: Vec<_> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).collect();
    all.sort();
    for old in all.iter().take(all.len().saturating_sub(30)) {
        let _ = std::fs::remove_file(old);
    }
}

fn sidebar_backup_dir(settings_path: &Path) -> PathBuf {
    settings_path.parent().unwrap_or(Path::new(".")).join("sidebar-backup")
}

/// The saved earlier sidebars, newest first: `{ at_ms, sidebar, sidebarLoose }`.
#[tauri::command]
async fn sidebar_backups(state: State<'_, AppState>) -> CmdResult<Vec<serde_json::Value>> {
    let dir = sidebar_backup_dir(&state.settings_path);
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        let mut files: Vec<_> = std::fs::read_dir(&dir).into_iter().flatten().flatten().map(|e| e.path()).collect();
        files.sort();
        for f in files.iter().rev() {
            let Some(ms) = f.file_stem().and_then(|s| s.to_str()).and_then(|s| s.parse::<u64>().ok()) else { continue };
            let Ok(mut v) = std::fs::read(f).map_err(|_| ()).and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).map_err(|_| ())) else { continue };
            v["at_ms"] = ms.into();
            out.push(v);
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn mkdir(state: State<'_, AppState>, path: PathBuf) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.mkdir(&path, Actor::Human)).await
}

#[tauri::command]
async fn redo_last(state: State<'_, AppState>) -> CmdResult<JournalEntry> {
    blocking(&state, |e| e.redo_last(Actor::Human)).await
}

#[tauri::command]
async fn undo_entry(state: State<'_, AppState>, id: String) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.undo(&id, Actor::Human)).await
}

#[tauri::command]
async fn ai_clients() -> Vec<ai_clients::AiClient> {
    let home = home_dir().unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || ai_clients::list(&home)).await.unwrap_or_default()
}

/// tsukimi-mcp sits next to the app (portable zip and installer alike).
fn mcp_exe() -> PathBuf {
    let name = if cfg!(windows) { "tsukimi-mcp.exe" } else { "tsukimi-mcp" };
    std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join(name))).unwrap_or_else(|| PathBuf::from(name))
}

#[tauri::command]
async fn ai_connect(id: String, on: bool) -> Result<(), String> {
    let home = home_dir().unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || ai_clients::set_connected(&home, &id, &mcp_exe(), on)).await.map_err(|e| e.to_string())?
}

/// The folder where an AI is only allowed to work through Tsukimi.
#[tauri::command]
fn ai_work_dir() -> String {
    home_dir().unwrap_or_default().join("Tsukimi-AI").display().to_string()
}

/// A practice folder with a few small files for the AI tour. Made fresh
/// (numbered if one is already there) and returned.
#[tauri::command]
fn ai_practice(folder: String) -> Result<String, String> {
    let base = Path::new(&folder);
    std::fs::create_dir_all(base).map_err(|e| e.to_string())?;
    let name = tsukimi_core::unique_name(base, "Tsukimi 練習", true);
    let dir = base.join(name);
    std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
    for (f, text) in [
        ("買い物メモ.txt", "牛乳\n卵\n"),
        ("会議メモ.txt", "12/25 定例\n"),
        ("予算.csv", "項目,金額\n紙,300\n"),
        ("売上.csv", "月,売上\n1,100\n"),
        ("写真の説明.md", "# 写真\n"),
        ("todo.md", "- 掃除\n"),
    ] {
        std::fs::write(dir.join(f), text).map_err(|e| e.to_string())?;
    }
    Ok(dir.display().to_string())
}

#[tauri::command]
async fn ai_only(id: String, folder: String, on: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || ai_clients::set_only(&id, Path::new(&folder), on)).await.map_err(|e| e.to_string())?
}

/// Which of `paths` exist now (links count as there). For the history
/// screen, to say before a press why something cannot be taken back.
#[tauri::command]
async fn paths_exist(paths: Vec<PathBuf>) -> Vec<bool> {
    tauri::async_runtime::spawn_blocking(move || paths.iter().map(|p| p.symlink_metadata().is_ok()).collect())
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn redo_entry(state: State<'_, AppState>, id: String) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.redo_entry(&id, Actor::Human)).await
}

/// The newest `limit` history entries, newest first, each with whether it
/// has been undone.
#[tauri::command]
async fn history(state: State<'_, AppState>, limit: usize) -> CmdResult<Vec<serde_json::Value>> {
    blocking(&state, move |e| {
        let all = e.history()?;
        let undone: std::collections::HashSet<String> = all
            .iter()
            .filter_map(|x| match &x.op {
                tsukimi_core::Op::Undo { target, .. } => Some(target.clone()),
                _ => None,
            })
            .collect();
        Ok(all
            .into_iter()
            .rev()
            .take(limit)
            .map(|x| {
                let u = undone.contains(&x.id);
                let mut v = serde_json::to_value(x).unwrap_or_default();
                v["undone"] = u.into();
                v
            })
            .collect())
    })
    .await
}

#[tauri::command]
async fn delete_permanently(state: State<'_, AppState>, paths: Vec<PathBuf>) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.delete_permanently(&paths, Actor::Human)).await
}

#[tauri::command]
async fn recycle(state: State<'_, AppState>, paths: Vec<PathBuf>) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.recycle_with(&paths, Actor::Human, recycle::send)).await
}

#[tauri::command]
async fn trash_list(state: State<'_, AppState>) -> CmdResult<Vec<tsukimi_core::TrashItem>> {
    blocking(&state, |e| e.trash_list()).await
}

#[tauri::command]
async fn trash_restore(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<Vec<JournalEntry>> {
    blocking(&state, move |e| e.trash_restore(&ids, Actor::Human)).await
}

/// Empty Tsukimi's trash (`ids` = None) or delete some items for good.
#[tauri::command]
async fn trash_purge(state: State<'_, AppState>, ids: Option<Vec<String>>) -> CmdResult<Option<JournalEntry>> {
    blocking(&state, move |e| e.trash_purge(ids.as_deref(), Actor::Human)).await
}

#[tauri::command]
async fn peek_text(state: State<'_, AppState>, path: PathBuf, max: usize) -> CmdResult<tsukimi_core::TextPeek> {
    blocking(&state, move |e| e.peek_text(&path, max.min(1 << 20))).await
}

#[tauri::command]
fn new_window(app: AppHandle, path: Option<String>) -> CmdResult<()> {
    windows_mgr::open_window(&app, path.as_deref()).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct SystemStatus {
    resident: bool,
    autostart: bool,
    default_app: defaults::Status,
    /// Installed with the installer (not the portable zip).
    installed: bool,
}

/// The question at start (open folders with Tsukimi?) is asked at most once
/// per run, in the first window, and never when Tsukimi started in the
/// background or with a folder to open.
static STARTUP_ASKED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn claim_startup_prompt() -> bool {
    !STARTUP_ASKED.swap(true, Ordering::Relaxed)
}

fn exe_path() -> PathBuf {
    std::env::current_exe().map(|p| dunce_path(&p)).unwrap_or_default()
}

fn dunce_path(p: &std::path::Path) -> PathBuf {
    let s = p.to_string_lossy();
    PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(&s))
}

#[tauri::command]
async fn update_check(app: AppHandle, force: bool) -> CmdResult<update::Check> {
    tauri::async_runtime::spawn_blocking(move || app.state::<update::Updater>().check(force))
        .await
        .map_err(|e| e.to_string())?
}

/// Open a release page. Only pages of Tsukimi's own repository.
#[tauri::command]
fn open_release_page(app: AppHandle, url: String) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    let base = format!("https://github.com/{}/releases", update::REPO);
    if url != base && !url.starts_with(&(base.clone() + "/")) {
        return Err("Tsukimi のリリースのページではない".into());
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

#[derive(serde::Serialize)]
struct PathKind {
    /// "dir", "file", or None when the path is gone or did not answer.
    kind: Option<&'static str>,
    /// For a shortcut (.lnk) to a folder: that folder.
    target: Option<PathBuf>,
}

/// What each path is, for sidebar entries dropped from other apps. A path
/// that does not answer within a few seconds (a sleeping network drive)
/// comes back unknown instead of holding the caller.
#[tauri::command]
async fn path_kinds(paths: Vec<PathBuf>) -> Vec<PathKind> {
    let n = paths.len();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let kind = |p: &std::path::Path| std::fs::metadata(p).ok().map(|m| if m.is_dir() { "dir" } else { "file" });
        let is_lnk = |p: &PathBuf| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("lnk"));
        let links: Vec<PathBuf> = paths.iter().filter(|p| is_lnk(p)).cloned().collect();
        let mut targets = winplaces::link_targets(links).into_iter();
        let out: Vec<PathKind> = paths
            .iter()
            .map(|p| {
                let target = if is_lnk(p) { targets.next().flatten().filter(|t| kind(t) == Some("dir")) } else { None };
                PathKind { kind: if target.is_some() { Some("dir") } else { kind(p) }, target }
            })
            .collect();
        let _ = tx.send(out);
    });
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(4)).ok())
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| (0..n).map(|_| PathKind { kind: None, target: None }).collect())
}

#[derive(serde::Serialize)]
struct LinkInfo {
    target: PathBuf,
    dir: bool,
}

/// Where shortcuts point, from the shortcut files alone (never the target).
#[tauri::command]
async fn link_info(paths: Vec<PathBuf>) -> Vec<Option<LinkInfo>> {
    tauri::async_runtime::spawn_blocking(move || {
        winplaces::link_details(paths).into_iter().map(|x| x.map(|(target, dir)| LinkInfo { target, dir })).collect()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
fn running_jobs(state: State<'_, AppState>) -> usize {
    state.jobs.running()
}

/// Start Tsukimi again (for settings read only at start, like the GPU).
/// The new one waits until this one is gone, so it does not hand itself
/// over to this one as a second start.
#[tauri::command]
fn relaunch(app: AppHandle) -> CmdResult<()> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    std::process::Command::new(exe)
        .env("TSUKIMI_WAIT_PID", std::process::id().to_string())
        .spawn()
        .map_err(|e| e.to_string())?;
    app.exit(0);
    Ok(())
}

/// The other side of `relaunch`: wait (at most 10 s) for the old one to end.
fn wait_for_previous() {
    let Some(pid) = std::env::var("TSUKIMI_WAIT_PID").ok().and_then(|v| v.parse::<u32>().ok()) else { return };
    std::env::remove_var("TSUKIMI_WAIT_PID");
    #[cfg(windows)]
    unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
        if let Ok(h) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(h, 10_000);
            let _ = CloseHandle(h);
        }
    }
    #[cfg(not(windows))]
    {
        let started = std::time::Instant::now();
        let proc = PathBuf::from(format!("/proc/{pid}"));
        while proc.exists() && started.elapsed() < std::time::Duration::from_secs(10) {
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }
}

/// Download and start the installer, then quit so it can replace the app.
#[tauri::command]
async fn update_install(app: AppHandle) -> CmdResult<()> {
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || a.state::<update::Updater>().install())
        .await
        .map_err(|e| e.to_string())??;
    app.exit(0);
    Ok(())
}

#[tauri::command]
fn system_status(app: AppHandle) -> SystemStatus {
    use tauri_plugin_autostart::ManagerExt;
    SystemStatus {
        resident: windows_mgr::RESIDENT.load(Ordering::Relaxed),
        autostart: app.autolaunch().is_enabled().unwrap_or(false),
        default_app: defaults::status(&exe_path()),
        installed: update::installed(),
    }
}

#[tauri::command]
fn set_resident(on: bool) {
    windows_mgr::RESIDENT.store(on && cfg!(windows), Ordering::Relaxed);
}

#[tauri::command]
fn set_autostart(app: AppHandle, on: bool) -> CmdResult<()> {
    use tauri_plugin_autostart::ManagerExt;
    let a = app.autolaunch();
    if on { a.enable() } else { a.disable() }.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_default_app(on: bool) -> CmdResult<defaults::Status> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup = default_data_dir().join("default-app-backup.json");
        let exe = exe_path();
        if on { defaults::enable(&exe, &backup) } else { defaults::disable(&exe, &backup) }?;
        Ok(defaults::status(&exe))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn create_file(state: State<'_, AppState>, path: PathBuf) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| e.create_file(&path, Actor::Human)).await
}

/// A Windows shortcut (.lnk) to `target`, made in `dir` and named like
/// Explorer does ("X - ショートカット.lnk").
#[tauri::command]
async fn create_shortcut(state: State<'_, AppState>, target: PathBuf, dir: PathBuf) -> CmdResult<JournalEntry> {
    blocking(&state, move |e| {
        let base = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "ドライブ".into());
        let name = tsukimi_core::unique_name(&dir, &format!("{base} - ショートカット.lnk"), false);
        e.create_with(&dir.join(name), Actor::Human, |at| shortcut::create(&target, at))
    })
    .await
}

fn file_label(p: &std::path::Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string_lossy().into_owned())
}

/// Zip `sources` next to the first one, as a background job.
#[tauri::command]
fn start_compress(app: AppHandle, state: State<'_, AppState>, sources: Vec<PathBuf>, format: Option<String>) -> u64 {
    let engine = state.engine.clone();
    let format = if format.as_deref() == Some("7z") { "7z" } else { "zip" };
    let title = match sources.as_slice() {
        [one] => format!("「{}」を {format} に圧縮", file_label(one)),
        many => format!("{} 個を {format} に圧縮", many.len()),
    };
    state.jobs.spawn(app, "zip", title, move |cancel, sink| {
        let out = engine.compress_as(&sources, None, format, Actor::Human, cancel, sink).map_err(|e| e.to_string())?;
        let cancelled = out.cancelled;
        Ok((serde_json::to_value(out).map_err(|e| e.to_string())?, cancelled))
    })
}

/// Extract a zip into a folder next to it, as a background job.
#[tauri::command]
fn start_extract(app: AppHandle, state: State<'_, AppState>, archive: PathBuf) -> u64 {
    let engine = state.engine.clone();
    let title = format!("「{}」を展開", file_label(&archive));
    state.jobs.spawn(app, "unzip", title, move |cancel, sink| {
        let out = engine.extract(&archive, None, Actor::Human, cancel, sink).map_err(|e| e.to_string())?;
        let cancelled = out.cancelled;
        Ok((serde_json::to_value(out).map_err(|e| e.to_string())?, cancelled))
    })
}

#[tauri::command]
async fn undo_last(state: State<'_, AppState>) -> CmdResult<JournalEntry> {
    blocking(&state, |e| e.undo_last(Actor::Human)).await
}

#[tauri::command]
async fn plan_transfer(state: State<'_, AppState>, sources: Vec<PathBuf>, dest: PathBuf) -> CmdResult<Plan> {
    blocking(&state, move |e| e.plan_transfer(&sources, &dest)).await
}

/// Start a copy or move as a background job and return its id at once.
#[tauri::command]
fn start_transfer(
    app: AppHandle,
    state: State<'_, AppState>,
    sources: Vec<PathBuf>,
    dest: PathBuf,
    mode: TransferMode,
    conflict: Conflict,
) -> u64 {
    let engine = state.engine.clone();
    let (kind, verb) = match mode {
        TransferMode::Copy => ("copy", "コピー"),
        TransferMode::Move => ("move", "移動"),
    };
    let title = format!(
        "{} 個を「{}」へ{}",
        sources.len(),
        dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| dest.to_string_lossy().into_owned()),
        verb
    );
    state.jobs.spawn(app, kind, title, move |cancel, sink| {
        let out = engine
            .transfer(&sources, &dest, mode, &conflict, Actor::Human, cancel, sink)
            .map_err(|e| e.to_string())?;
        let cancelled = out.cancelled;
        Ok((serde_json::to_value(out).map_err(|e| e.to_string())?, cancelled))
    })
}

#[tauri::command]
fn cancel_job(state: State<'_, AppState>, id: u64) {
    state.jobs.cancel(id);
}

#[tauri::command]
async fn clipboard_set(state: State<'_, AppState>, paths: Vec<PathBuf>, cut: bool) -> CmdResult<()> {
    state.clipboard.set(FileClip { paths, cut })
}

#[tauri::command]
async fn clipboard_get(state: State<'_, AppState>) -> CmdResult<FileClip> {
    Ok(state.clipboard.get())
}

#[tauri::command]
async fn clipboard_clear(state: State<'_, AppState>) -> CmdResult<()> {
    state.clipboard.clear();
    Ok(())
}

/// The Windows shell's context menu for these items (or run one of its
/// verbs, such as "properties"). Returns whether something was run, so the
/// UI can refresh the folder.
#[tauri::command]
async fn shell_menu(paths: Vec<PathBuf>, verb: Option<String>, extended: bool) -> CmdResult<bool> {
    tauri::async_runtime::spawn_blocking(move || shell_menu::show(paths, verb, extended))
        .await
        .map_err(|e| e.to_string())?
}

/// Hand a drag that left the window to the OS, so the files can be dropped
/// into Explorer, a browser, a chat app… Runs on the main thread, where the
/// window's OLE drag-and-drop lives.
#[tauri::command]
async fn start_os_drag(window: tauri::WebviewWindow, paths: Vec<PathBuf>, move_mode: bool) -> CmdResult<()> {
    #[cfg(windows)]
    {
        let w = window.clone();
        window
            .run_on_main_thread(move || {
                let options = drag::Options {
                    mode: if move_mode { drag::DragMode::Move } else { drag::DragMode::Copy },
                    ..Default::default()
                };
                let image = drag::Image::Raw(include_bytes!("../icons/32x32.png").to_vec());
                let _ = drag::start_drag(&w, drag::DragItem::Files(paths), image, |_, _| {}, options);
            })
            .map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = (window, paths, move_mode);
        Err("この OS では他のアプリへのドラッグに未対応".into())
    }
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

/// Let the person choose a folder. `None` when they close the dialog.
#[tauri::command]
async fn pick_folder(app: tauri::AppHandle, title: String) -> CmdResult<Option<PathBuf>> {
    use tauri_plugin_dialog::DialogExt;
    tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title(title)
            .blocking_pick_folder()
            .map(|p| p.into_path().map_err(|e| e.to_string()))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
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


struct SystemSettings {
    resident: bool,
    open_in_tab: bool,
}

/// The few settings the Rust side needs before any window exists.
fn read_system_settings(path: &std::path::Path) -> SystemSettings {
    let v: serde_json::Value = std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
    SystemSettings {
        resident: v["system"]["resident"].as_bool().unwrap_or(true),
        open_in_tab: v["system"]["openInTab"].as_bool().unwrap_or(true),
    }
}

fn open_in_tab(app: &AppHandle) -> bool {
    let state = app.state::<AppState>();
    read_system_settings(&state.settings_path).open_in_tab
}

/// The folders this window's tabs show; they reload when changed outside.
/// Off the main thread: watching a folder on a network share that does not
/// answer can block for a long time, and the window must not freeze.
#[tauri::command]
async fn watch_dirs(window: tauri::Window, paths: Vec<String>) -> CmdResult<()> {
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || app.state::<watch::Watch>().set(&label, paths))
        .await
        .map_err(|e| e.to_string())
}

/// Width and height of an image, read from its header only. Off the main
/// thread, so a share that does not answer only delays the hover card.
#[tauri::command]
async fn image_size(path: String) -> CmdResult<Option<(usize, usize)>> {
    tauri::async_runtime::spawn_blocking(move || imagesize::size(&path).ok().map(|s| (s.width, s.height)))
        .await
        .map_err(|e| e.to_string())
}

fn main() {
    wait_for_previous();
    let launch = windows_mgr::parse_args(std::env::args());
    tauri::Builder::default()
        // Must come first: a second start hands its arguments to the
        // running Tsukimi and exits.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Looking at the path (is it a folder? a file?) can hang on a
            // network share that does not answer: keep it off the main thread.
            let app = app.clone();
            std::thread::spawn(move || {
                let l = windows_mgr::parse_args(argv);
                windows_mgr::handle_launch(&app, l, open_in_tab(&app));
            });
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Tsukimi needs no raw mouse or keyboard events; asking for none keeps
        // it out of the system's input path entirely.
        .device_event_filter(tauri::DeviceEventFilter::Always)
        .register_asynchronous_uri_scheme_protocol("thumb", |_ctx, request, responder| thumbs::handle(request, responder))
        .setup(|app| {
            let dir = default_data_dir();
            stall::watch(dir.join("stall.log"));
            let engine = Engine::open(&dir, Scope::unrestricted())?;
            app.manage(update::Updater::default());
            app.manage(watch::Watch::default());
            app.state::<watch::Watch>().start(app.handle().clone());
            app.manage(AppState {
                engine: Arc::new(engine),
                search_cancel: Mutex::new(Default::default()),
                settings_path: dir.join("settings.json"),
                jobs: Arc::new(Jobs::default()),
                clipboard: Clipboard::default(),
            });
            let saved = read_system_settings(&dir.join("settings.json"));
            // The tray (and so staying resident) is a Windows feature here;
            // elsewhere it needs libappindicator, which may be missing.
            windows_mgr::RESIDENT.store(saved.resident && cfg!(windows), Ordering::Relaxed);
            #[cfg(windows)]
            if let Err(e) = windows_mgr::setup_tray(app.handle()) {
                eprintln!("tray icon: {e}");
            }
            let mut l = launch;
            if l.background || l.path.is_some() {
                STARTUP_ASKED.store(true, Ordering::Relaxed);
            }
            if l.background && !saved.resident {
                l.background = false;
            }
            if l.background && l.path.is_none() {
                return Ok(());
            }
            windows_mgr::handle_launch(app.handle(), l, false);
            if app.webview_windows().is_empty() {
                windows_mgr::open_window(app.handle(), None)?;
            }
            Ok(())
        })
        .on_window_event(|w, e| {
            if let tauri::WindowEvent::Destroyed = e {
                if let Some(watch) = w.try_state::<watch::Watch>() {
                    watch.set(w.label(), Vec::new());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            relaunch,
            image_size,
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
            undo_last,
            open_path,
            pick_image,
            plan_transfer,
            start_transfer,
            cancel_job,
            clipboard_set,
            clipboard_get,
            clipboard_clear,
            start_os_drag,
            shell_menu,
            create_file,
            create_shortcut,
            start_compress,
            start_extract,
            redo_last,
            undo_entry,
            redo_entry,
            paths_exist,
            ai_clients,
            ai_connect,
            ai_work_dir,
            ai_only,
            ai_practice,
            pick_folder,
            link_info,
            history,
            delete_permanently,
            recycle,
            trash_list,
            trash_restore,
            trash_purge,
            peek_text,
            new_window,
            system_status,
            set_resident,
            set_autostart,
            set_default_app,
            watch_dirs,
            drive_space,
            map_drive,
            disconnect_drive,
            elevated_op,
            update_check,
            update_install,
            open_release_page,
            running_jobs,
            path_kinds,
            claim_startup_prompt,
            sidebar_backups
        ])
        .build(tauri::generate_context!())
        .expect("failed to start Tsukimi")
        .run(|_app, ev| {
            // Closing the last window keeps Tsukimi in the tray, so the next
            // Win+E or folder opens at once. "Tsukimi を終了" really quits.
            if let tauri::RunEvent::ExitRequested { code: None, api, .. } = ev {
                if windows_mgr::RESIDENT.load(Ordering::Relaxed) {
                    api.prevent_exit();
                }
            }
        });
}
