//! Long operations (copy, move, zip, delete…) run as jobs on their own
//! threads. The UI gets progress through the `job` event and can cancel a
//! job at any time; nothing here ever runs on the UI thread.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tsukimi_core::Progress;

#[derive(Default)]
pub struct Jobs {
    next: AtomicU64,
    running: Mutex<HashMap<u64, Arc<AtomicBool>>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobState {
    Running,
    Done,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize)]
pub struct JobEvent {
    pub id: u64,
    /// What the UI shows, e.g. "コピー" / "移動".
    pub kind: String,
    pub title: String,
    pub state: JobState,
    pub progress: Progress,
    /// Final result (shape depends on the job), only when finished.
    pub outcome: Option<serde_json::Value>,
    pub error: Option<String>,
}

impl Jobs {
    /// Start `work` on a new thread. `work` gets the cancel flag and a
    /// progress callback and returns the outcome.
    pub fn spawn<F>(self: &Arc<Self>, app: AppHandle, kind: &str, title: String, work: F) -> u64
    where
        F: FnOnce(&AtomicBool, &(dyn Fn(&Progress) + Sync)) -> Result<(serde_json::Value, bool), String>
            + Send
            + 'static,
    {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let cancel = Arc::new(AtomicBool::new(false));
        self.running.lock().unwrap().insert(id, cancel.clone());
        let jobs = self.clone();
        let kind = kind.to_owned();
        std::thread::spawn(move || {
            let base = JobEvent {
                id,
                kind,
                title,
                state: JobState::Running,
                progress: Progress::default(),
                outcome: None,
                error: None,
            };
            let emit = |e: &JobEvent| {
                let _ = app.emit("job", e);
            };
            let last = Mutex::new(Progress::default());
            let sink = |p: &Progress| {
                *last.lock().unwrap() = p.clone();
                emit(&JobEvent { progress: p.clone(), ..base.clone() });
            };
            emit(&base);
            let result = work(&cancel, &sink);
            let progress = last.lock().unwrap().clone();
            let end = match result {
                Ok((outcome, cancelled)) => JobEvent {
                    state: if cancelled { JobState::Cancelled } else { JobState::Done },
                    progress,
                    outcome: Some(outcome),
                    ..base.clone()
                },
                Err(e) => JobEvent { state: JobState::Failed, progress, error: Some(e), ..base.clone() },
            };
            emit(&end);
            jobs.running.lock().unwrap().remove(&id);
        });
        id
    }

    /// How many jobs are still running (an update waits for them).
    pub fn running(&self) -> usize {
        self.running.lock().unwrap().len()
    }

    pub fn cancel(&self, id: u64) {
        if let Some(c) = self.running.lock().unwrap().get(&id) {
            c.store(true, Ordering::Relaxed);
        }
    }
}
