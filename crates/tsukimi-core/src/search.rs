use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use rayon::prelude::*;
use serde::Serialize;

use crate::engine::{info, EntryInfo};

#[derive(Debug, Clone, Serialize)]
pub struct SearchResult {
    pub hits: Vec<EntryInfo>,
    /// More matches exist than `limit`.
    pub truncated: bool,
    /// A newer search replaced this one before it finished.
    pub cancelled: bool,
}

struct Ctx<'a> {
    terms: Vec<String>,
    limit: usize,
    found: AtomicUsize,
    hits: Mutex<Vec<EntryInfo>>,
    cancel: &'a AtomicBool,
}

/// Name search under `root`. Every space-separated term must appear in the
/// name (case-insensitive). Links are listed but not followed.
pub(crate) fn search(root: &Path, query: &str, limit: usize, cancel: &AtomicBool) -> SearchResult {
    let ctx = Ctx {
        terms: query.split_whitespace().map(str::to_lowercase).collect(),
        limit,
        found: AtomicUsize::new(0),
        hits: Mutex::new(Vec::new()),
        cancel,
    };
    if !ctx.terms.is_empty() {
        walk(root, &ctx);
    }
    let found = ctx.found.load(Ordering::Relaxed);
    let mut hits = ctx.hits.into_inner().unwrap_or_default();
    hits.truncate(limit);
    SearchResult {
        hits,
        truncated: found > limit,
        cancelled: cancel.load(Ordering::Relaxed),
    }
}

fn walk(dir: &Path, ctx: &Ctx) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let entries: Vec<_> = rd.flatten().collect();
    entries.into_par_iter().for_each(|entry| {
        if ctx.cancel.load(Ordering::Relaxed) || ctx.found.load(Ordering::Relaxed) > ctx.limit {
            return;
        }
        let meta = entry.metadata().ok();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if ctx.terms.iter().all(|t| name.contains(t.as_str())) {
            let n = ctx.found.fetch_add(1, Ordering::Relaxed);
            if n < ctx.limit {
                if let Ok(mut h) = ctx.hits.lock() {
                    h.push(info(entry.path(), meta.clone()));
                }
            }
        }
        if matches!(&meta, Some(m) if m.is_dir() && !m.is_symlink()) {
            walk(&entry.path(), ctx);
        }
    });
}
