//! Folder watching: each window says which folders its tabs show, and
//! gets a "dir-changed" event when something inside one of them changes
//! (another app downloads, deletes or renames a file).
//!
//! One watcher for the whole app, non-recursive, events grouped for a
//! moment so a big copy causes one reload, not thousands.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, RecvTimeoutError, Sender};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use tauri::{AppHandle, Emitter};

#[derive(Default)]
struct Inner {
    watcher: Option<RecommendedWatcher>,
    /// window label -> folders it shows
    by_window: HashMap<String, HashSet<PathBuf>>,
    watched: HashSet<PathBuf>,
}

#[derive(Default)]
pub struct Watch {
    inner: Mutex<Inner>,
}

const QUIET: Duration = Duration::from_millis(250);
const MAX_WAIT: Duration = Duration::from_millis(1000);

impl Watch {
    /// Start the watcher and the thread that turns file events into
    /// per-folder events for the windows.
    pub fn start(&self, app: AppHandle) {
        let (tx, rx) = channel::<PathBuf>();
        let watcher = make_watcher(tx);
        let mut g = self.inner.lock().unwrap();
        g.watcher = watcher;
        drop(g);
        std::thread::spawn(move || {
            let mut pending: HashSet<PathBuf> = HashSet::new();
            let mut first: Option<Instant> = None;
            loop {
                match rx.recv_timeout(QUIET) {
                    Ok(dir) => {
                        pending.insert(dir);
                        first.get_or_insert_with(Instant::now);
                        if first.is_some_and(|t| t.elapsed() < MAX_WAIT) {
                            continue;
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
                if pending.is_empty() {
                    continue;
                }
                first = None;
                let dirs: Vec<PathBuf> = pending.drain().collect();
                let Some(w) = tauri::Manager::try_state::<Watch>(&app) else { continue };
                let targets: Vec<(String, String)> = {
                    let g = w.inner.lock().unwrap();
                    g.by_window
                        .iter()
                        .flat_map(|(label, set)| {
                            dirs.iter().filter(|d| set.contains(*d)).map(move |d| (label.clone(), d.to_string_lossy().into_owned()))
                        })
                        .collect()
                };
                for (label, dir) in targets {
                    let _ = app.emit_to(label.as_str(), "dir-changed", dir);
                }
            }
        });
    }

    /// Replace the folders `window` shows.
    pub fn set(&self, window: &str, dirs: Vec<String>) {
        let mut g = self.inner.lock().unwrap();
        let set: HashSet<PathBuf> = dirs.into_iter().filter(|d| !d.is_empty()).map(PathBuf::from).collect();
        if set.is_empty() {
            g.by_window.remove(window);
        } else {
            g.by_window.insert(window.to_string(), set);
        }
        let want: HashSet<PathBuf> = g.by_window.values().flatten().cloned().collect();
        let Inner { watcher, watched, .. } = &mut *g;
        let Some(watcher) = watcher.as_mut() else { return };
        for gone in watched.difference(&want).cloned().collect::<Vec<_>>() {
            let _ = watcher.unwatch(&gone);
            watched.remove(&gone);
        }
        for new in want.difference(watched).cloned().collect::<Vec<_>>() {
            // A folder that can't be watched (gone, network share without
            // change notifications) is just not live; F5 still works.
            if watcher.watch(&new, RecursiveMode::NonRecursive).is_ok() {
                watched.insert(new);
            }
        }
    }
}

fn make_watcher(tx: Sender<PathBuf>) -> Option<RecommendedWatcher> {
    notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else { return };
        if matches!(ev.kind, notify::EventKind::Access(_)) {
            return;
        }
        for p in ev.paths {
            if let Some(parent) = p.parent().map(Path::to_path_buf) {
                let _ = tx.send(parent);
            }
            // The folder itself (deleted or renamed): its own view reloads.
            let _ = tx.send(p);
        }
    })
    .map_err(|e| eprintln!("folder watching unavailable: {e}"))
    .ok()
}
