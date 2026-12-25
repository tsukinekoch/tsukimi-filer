use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{Error, IoContext, Result};
use crate::transfer::{TransferMode, TransferRecord};

/// Who asked for an operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Actor {
    Human,
    Agent { name: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Op {
    Mkdir { path: PathBuf },
    Move { from: PathBuf, to: PathBuf },
    Copy { from: PathBuf, to: PathBuf },
    Trash { path: PathBuf, trash_id: String },
    /// Several renames inside their own folders, applied and undone as one.
    RenameBatch { pairs: Vec<RenamePair> },
    /// Copy or move of several items into one folder, undone as one.
    Transfer { mode: TransferMode, items: Vec<TransferRecord> },
    /// A new file, shortcut, zip or extracted folder. Undo sends it to the
    /// trash (its contents may have been edited since).
    Create {
        path: PathBuf,
        /// Set when the new thing came from making or unpacking an archive.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        how: Option<CreateHow>,
    },
    /// Something taken back out of Tsukimi's trash from the trash screen.
    Restore { path: PathBuf, trash_id: String },
    /// Deleted for good (Shift+Delete, or emptied from the trash). Cannot
    /// be undone; kept so the history shows it.
    Delete { paths: Vec<PathBuf> },
    /// Sent to the Windows Recycle Bin. Restore it from there.
    Recycle { paths: Vec<PathBuf> },
    Undo {
        target: String,
        /// Trash ids of what this undo put in the trash, in order, so a
        /// redo can bring them back instead of redoing the work.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        trashed: Vec<String>,
    },
    /// The change undone by `undo`, made again. `op` is what was done this
    /// time (with fresh trash ids).
    Redo { undo: String, op: Box<Op> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateHow {
    Compress,
    Extract,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenamePair {
    pub from: PathBuf,
    pub to: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub id: String,
    pub at_unix_ms: u64,
    pub actor: Actor,
    pub op: Op,
}

/// Append-only JSON Lines log of every change. One line is written with a
/// single `write_all` so entries from the GUI and an agent do not interleave
/// within a line.
pub(crate) struct Journal {
    path: PathBuf,
}

impl Journal {
    pub fn open(path: PathBuf) -> Result<Self> {
        OpenOptions::new().create(true).append(true).open(&path).at(&path)?;
        Ok(Self { path })
    }

    pub fn record(&self, actor: Actor, op: Op) -> Result<JournalEntry> {
        let entry = JournalEntry {
            id: new_id(),
            at_unix_ms: now_ms(),
            actor,
            op,
        };
        let mut line = serde_json::to_vec(&entry).map_err(|e| Error::Journal(e.to_string()))?;
        line.push(b'\n');
        OpenOptions::new()
            .append(true)
            .open(&self.path)
            .and_then(|mut f| f.write_all(&line))
            .at(&self.path)?;
        Ok(entry)
    }

    pub fn entries(&self) -> Result<Vec<JournalEntry>> {
        let file = File::open(&self.path).at(&self.path)?;
        let mut out = Vec::new();
        for line in BufReader::new(file).lines() {
            let line = line.at(&self.path)?;
            if line.trim().is_empty() {
                continue;
            }
            // A torn last line (crash mid-write) is skipped instead of
            // making the whole history unreadable.
            if let Ok(entry) = serde_json::from_str(&line) {
                out.push(entry);
            }
        }
        Ok(out)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub(crate) fn new_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{:013}-{}-{}", now_ms(), std::process::id(), n)
}
