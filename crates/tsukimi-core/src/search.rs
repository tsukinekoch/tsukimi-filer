use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::engine::{info, EntryInfo};
use crate::preview::text_preview;

/// Extra conditions for a search. All set conditions must hold. With a
/// type, size or content condition only files are found.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SearchFilter {
    /// Lower-case extensions without the dot; empty means any.
    pub exts: Vec<String>,
    pub modified_after_ms: Option<u64>,
    pub min_size: Option<u64>,
    /// Also find text files whose contents hold every term.
    pub content: bool,
}

impl SearchFilter {
    fn files_only(&self) -> bool {
        !self.exts.is_empty() || self.min_size.is_some() || self.content
    }
    fn narrows(&self) -> bool {
        !self.exts.is_empty() || self.min_size.is_some() || self.modified_after_ms.is_some()
    }
}

/// Files read for a content search: text kinds only, and not huge ones.
const CONTENT_MAX_BYTES: u64 = 8 * 1024 * 1024;
const TEXT_EXTS: &[&str] = &[
    "txt", "md", "csv", "tsv", "log", "ini", "cfg", "conf", "json", "toml", "yaml", "yml", "xml",
    "html", "htm", "css", "js", "ts", "rs", "py", "java", "cs", "cpp", "c", "h", "go", "rb", "php",
    "lua", "sh", "bat", "cmd", "ps1", "sql", "sk",
];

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
    filter: &'a SearchFilter,
    limit: usize,
    found: AtomicUsize,
    hits: Mutex<Vec<EntryInfo>>,
    cancel: &'a AtomicBool,
}

/// Name search under `root`. Every space-separated term must appear in the
/// name (case-insensitive). Links are listed but not followed.
pub(crate) fn search(
    root: &Path,
    query: &str,
    filter: &SearchFilter,
    limit: usize,
    cancel: &AtomicBool,
) -> SearchResult {
    let ctx = Ctx {
        terms: query.split_whitespace().map(str::to_lowercase).collect(),
        filter,
        limit,
        found: AtomicUsize::new(0),
        hits: Mutex::new(Vec::new()),
        cancel,
    };
    // Nothing typed and nothing to narrow by would list every file.
    if !ctx.terms.is_empty() || filter.narrows() {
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
        if matches(&entry.path(), meta.as_ref(), ctx) {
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

fn matches(path: &Path, meta: Option<&fs::Metadata>, ctx: &Ctx) -> bool {
    let f = ctx.filter;
    let is_file = meta.is_some_and(|m| m.is_file());
    if f.files_only() && !is_file {
        return false;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if !f.exts.is_empty() && !f.exts.contains(&ext) {
        return false;
    }
    if let Some(min) = f.min_size {
        if meta.map_or(0, |m| m.len()) < min {
            return false;
        }
    }
    if let Some(after) = f.modified_after_ms {
        let at = meta
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64);
        if at < after {
            return false;
        }
    }
    if ctx.terms.iter().all(|t| name.contains(t.as_str())) {
        return true;
    }
    f.content
        && is_file
        && TEXT_EXTS.contains(&ext.as_str())
        && meta.is_some_and(|m| m.len() <= CONTENT_MAX_BYTES)
        && content_has(path, &ctx.terms)
}

fn content_has(path: &Path, terms: &[String]) -> bool {
    let Ok(bytes) = fs::read(path) else {
        return false;
    };
    let Some(text) = text_preview(&bytes, false) else {
        return false;
    };
    let text = text.to_lowercase();
    terms.iter().all(|t| text.contains(t.as_str()))
}
