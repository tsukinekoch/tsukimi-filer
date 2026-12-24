//! Compare two folders: what is only on one side, and which files differ.
//! Files are compared by size and modification time, not by contents, so
//! a compare of two large folders on a network share stays quick.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;

use crate::engine::{info, EntryInfo, EntryKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffKind {
    OnlyLeft,
    OnlyRight,
    /// Both have it, but size or time differ (or one is a file, one a folder).
    Differs,
}

#[derive(Debug, Clone, Serialize)]
pub struct Diff {
    /// Path below the compared folders, with `/` between parts.
    pub rel: String,
    pub kind: DiffKind,
    pub left: Option<EntryInfo>,
    pub right: Option<EntryInfo>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Comparison {
    pub diffs: Vec<Diff>,
    /// Files found the same on both sides.
    pub same: usize,
    /// More differences exist than were listed.
    pub truncated: bool,
    pub cancelled: bool,
}

/// Times within this much count as the same (FAT and some shares round to 2 s).
const TIME_SLACK_MS: u64 = 2000;

pub(crate) fn compare(left: &Path, right: &Path, limit: usize, cancel: &AtomicBool) -> Comparison {
    let mut out = Comparison {
        diffs: Vec::new(),
        same: 0,
        truncated: false,
        cancelled: false,
    };
    walk(left, right, "", limit, cancel, &mut out);
    out.cancelled = cancel.load(Ordering::Relaxed);
    out
}

fn children(dir: &Path) -> BTreeMap<String, EntryInfo> {
    let Ok(rd) = fs::read_dir(dir) else {
        return BTreeMap::new();
    };
    rd.flatten()
        .map(|e| {
            // Windows names compare without case.
            let key = e.file_name().to_string_lossy().to_lowercase();
            (key, info(e.path(), e.metadata().ok()))
        })
        .collect()
}

fn walk(l: &Path, r: &Path, prefix: &str, limit: usize, cancel: &AtomicBool, out: &mut Comparison) {
    let left = children(l);
    let mut right = children(r);
    let push = |out: &mut Comparison, d: Diff| {
        if out.diffs.len() < limit {
            out.diffs.push(d);
        } else {
            out.truncated = true;
        }
    };
    for (key, a) in left {
        if cancel.load(Ordering::Relaxed) || out.truncated {
            return;
        }
        let rel = format!("{prefix}{}", a.name);
        match right.remove(&key) {
            None => push(
                out,
                Diff {
                    rel,
                    kind: DiffKind::OnlyLeft,
                    left: Some(a),
                    right: None,
                },
            ),
            Some(b) => match (a.kind, b.kind) {
                (EntryKind::Dir, EntryKind::Dir) => {
                    let (ap, bp) = (a.path.clone(), b.path.clone());
                    walk(&ap, &bp, &format!("{rel}/"), limit, cancel, out);
                }
                (EntryKind::File, EntryKind::File) if same_file(&a, &b) => out.same += 1,
                _ => push(
                    out,
                    Diff {
                        rel,
                        kind: DiffKind::Differs,
                        left: Some(a),
                        right: Some(b),
                    },
                ),
            },
        }
    }
    for b in right.into_values() {
        if out.truncated {
            return;
        }
        let rel = format!("{prefix}{}", b.name);
        push(
            out,
            Diff {
                rel,
                kind: DiffKind::OnlyRight,
                left: None,
                right: Some(b),
            },
        );
    }
}

fn same_file(a: &EntryInfo, b: &EntryInfo) -> bool {
    a.size == b.size
        && match (a.modified_unix_ms, b.modified_unix_ms) {
            (Some(x), Some(y)) => x.abs_diff(y) <= TIME_SLACK_MS,
            _ => true,
        }
}
