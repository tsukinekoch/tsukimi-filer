//! Copying and moving many items with progress, cancellation and a choice
//! of what to do when a name is already taken.
//!
//! The copy itself runs without the engine lock, so a long copy never
//! blocks renames, undo or the other front ends; only the journal entry is
//! written under the lock at the end.

use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::error::{Error, IoContext, Result};
use crate::rename::fold;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferMode {
    Copy,
    Move,
}

/// What to do when the destination folder already has an entry with the
/// same name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Conflict {
    /// Keep both: the new one gets a name from `template` (`{name}`,
    /// `{n}`), e.g. `{name} ({n})`. The extension is always added back as
    /// it was; an `{ext}` from older settings is ignored.
    KeepBoth { template: String },
    Skip,
    /// Send the existing entry to Tsukimi's trash first (so it can be
    /// undone), then put the new one in its place.
    Replace,
}

impl Default for Conflict {
    fn default() -> Self {
        Conflict::KeepBoth {
            template: DEFAULT_DUPLICATE_TEMPLATE.into(),
        }
    }
}

pub const DEFAULT_DUPLICATE_TEMPLATE: &str = "{name} ({n})";

#[derive(Debug, Clone, Default, Serialize)]
pub struct Progress {
    pub total_bytes: u64,
    pub done_bytes: u64,
    pub total_files: u64,
    pub done_files: u64,
    /// Path being copied right now.
    pub current: Option<PathBuf>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Side {
    pub dir: bool,
    /// Files only (a folder's size is not counted here).
    pub size: Option<u64>,
    pub modified_unix_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Clash {
    pub name: String,
    /// What is being brought in.
    pub incoming: Side,
    /// What is already there.
    pub existing: Side,
}

impl Side {
    pub(crate) fn of(path: &Path) -> Side {
        let meta = path.symlink_metadata().ok();
        let dir = meta.as_ref().is_some_and(|m| m.is_dir());
        Side {
            dir,
            size: meta.as_ref().filter(|_| !dir).map(|m| m.len()),
            modified_unix_ms: meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct Plan {
    /// Names (in the destination) that already exist.
    pub conflicts: Vec<String>,
    /// The same, with both sides' size and date, so a person can compare.
    pub clashes: Vec<Clash>,
    pub total_bytes: u64,
    pub total_files: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferRecord {
    pub from: PathBuf,
    pub to: PathBuf,
    /// The entry that was in the way and went to the trash (Replace).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced_trash_id: Option<String>,
}

pub(crate) fn split_name(name: &str, is_dir: bool) -> (&str, &str) {
    if is_dir {
        return (name, "");
    }
    match name.rfind('.') {
        Some(i) if i > 0 => (&name[..i], &name[i..]),
        _ => (name, ""),
    }
}

/// A name in `dir` that nothing has yet: `name`, or `name (2)`-style.
pub fn unique_name(dir: &Path, name: &str, is_dir: bool) -> String {
    name_or_free(dir, name, is_dir)
}

/// `name` itself when nothing in `dir` has it, otherwise the first free
/// numbered name.
pub(crate) fn name_or_free(dir: &Path, name: &str, is_dir: bool) -> String {
    if dir.join(name).symlink_metadata().is_err() {
        name.to_owned()
    } else {
        free_name(dir, name, is_dir, DEFAULT_DUPLICATE_TEMPLATE)
    }
}

/// First free name in `dir` for `name`, using `template`.
pub(crate) fn free_name(dir: &Path, name: &str, is_dir: bool, template: &str) -> String {
    let (stem, ext) = split_name(name, is_dir);
    let template = template.replace("{ext}", "");
    let template = if template.contains("{n}") { template.as_str() } else { DEFAULT_DUPLICATE_TEMPLATE };
    for n in 1.. {
        let candidate = template.replace("{name}", stem).replace("{n}", &n.to_string()) + ext;
        if crate::rename::validate_name(&candidate).is_ok() && dir.join(&candidate).symlink_metadata().is_err() {
            return candidate;
        }
    }
    unreachable!()
}

pub(crate) fn measure(paths: &[PathBuf], cancel: &AtomicBool) -> (u64, u64) {
    fn walk(p: &Path, acc: &mut (u64, u64), cancel: &AtomicBool) {
        if cancel.load(Ordering::Relaxed) {
            return;
        }
        let Ok(m) = fs::symlink_metadata(p) else { return };
        if m.is_dir() {
            if let Ok(rd) = fs::read_dir(p) {
                for e in rd.flatten() {
                    walk(&e.path(), acc, cancel);
                }
            }
        } else {
            acc.0 += m.len();
            acc.1 += 1;
        }
    }
    let mut acc = (0, 0);
    for p in paths {
        walk(p, &mut acc, cancel);
    }
    acc
}

/// Reports progress at most ~10 times a second.
pub(crate) struct Reporter<'a> {
    pub progress: Progress,
    last: Instant,
    sink: &'a (dyn Fn(&Progress) + Sync),
}

impl<'a> Reporter<'a> {
    pub fn new(progress: Progress, sink: &'a (dyn Fn(&Progress) + Sync)) -> Self {
        Self { progress, last: Instant::now() - Duration::from_secs(1), sink }
    }
    pub fn tick(&mut self, force: bool) {
        if force || self.last.elapsed() >= Duration::from_millis(100) {
            self.last = Instant::now();
            (self.sink)(&self.progress);
        }
    }
}

/// Copy one file, reporting bytes and stopping when `cancel` is set.
/// The data goes to a temporary name next to the target and is renamed
/// into place only when complete, so a crash or a pulled drive never
/// leaves a cut-off file under the real name. With `durable` (moves) the
/// data is flushed to the disk first, because the source is deleted next.
/// Modification time is kept; an existing target is never overwritten.
pub(crate) fn copy_file(from: &Path, to: &Path, rep: &mut Reporter, cancel: &AtomicBool, durable: bool) -> Result<()> {
    rep.progress.current = Some(from.to_owned());
    let part = part_name(to);
    let result = copy_file_inner(from, to, &part, rep, cancel, durable);
    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    rep.progress.done_files += 1;
    rep.tick(false);
    result
}

/// `name.ext` -> `name.ext.tsukimi-part`, in the same folder.
pub(crate) fn part_name(to: &Path) -> PathBuf {
    let mut n = to.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    n.push(".tsukimi-part");
    to.with_file_name(n)
}

fn copy_file_inner(from: &Path, to: &Path, part: &Path, rep: &mut Reporter, cancel: &AtomicBool, durable: bool) -> Result<()> {
    if to.symlink_metadata().is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)).at(to);
    }
    let mut src = fs::File::open(from).at(from)?;
    let meta = src.metadata().at(from)?;
    // A leftover from an earlier, interrupted copy of the same file.
    let _ = fs::remove_file(part);
    let mut dst = fs::OpenOptions::new().write(true).create_new(true).open(part).at(to)?;
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let n = src.read(&mut buf).at(from)?;
        if n == 0 {
            break;
        }
        dst.write_all(&buf[..n]).at(to)?;
        rep.progress.done_bytes += n as u64;
        rep.tick(false);
    }
    dst.set_permissions(meta.permissions()).ok();
    if let Ok(m) = meta.modified() {
        dst.set_modified(m).ok();
    }
    if durable {
        dst.sync_all().at(to)?;
    }
    drop(dst);
    if to.symlink_metadata().is_ok() {
        return Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)).at(to);
    }
    fs::rename(part, to).at(to)
}

pub(crate) fn copy_tree(from: &Path, to: &Path, rep: &mut Reporter, cancel: &AtomicBool, durable: bool) -> Result<()> {
    let meta = fs::symlink_metadata(from).at(from)?;
    if meta.is_dir() {
        fs::create_dir(to).at(to)?;
        let entries: Vec<_> = fs::read_dir(from).at(from)?.collect();
        for entry in entries {
            let entry = entry.at(from)?;
            copy_tree(&entry.path(), &to.join(entry.file_name()), rep, cancel, durable)?;
        }
        Ok(())
    } else {
        copy_file(from, to, rep, cancel, durable)
    }
}

pub(crate) fn remove_tree(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).at(path)?;
    if meta.is_dir() && !meta.is_symlink() {
        fs::remove_dir_all(path).at(path)
    } else {
        fs::remove_file(path).at(path)
    }
}

/// `to` is `from` itself or lies inside it (moving/copying a folder into
/// itself would never end).
pub(crate) fn is_inside(to: &Path, from: &Path) -> bool {
    let (t, f) = (fold(to), fold(from));
    let sep = if f.contains('\\') { '\\' } else { '/' };
    t == f || t.starts_with(&format!("{}{}", f.trim_end_matches(sep), sep))
}

pub(crate) fn is_cross_device(e: &std::io::Error) -> bool {
    e.kind() == ErrorKind::CrossesDevices
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_names_keep_the_extension_whatever_the_template() {
        let tmp = std::env::temp_dir().join(format!("tsukimi-dup-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        for n in ["写真.jpg", ".gitignore", "a.tar.gz", "noext"] {
            fs::write(tmp.join(n), "").unwrap();
        }
        assert_eq!(free_name(&tmp, "写真.jpg", false, "{name} ({n})"), "写真 (1).jpg");
        // Older settings with {ext}: the same result, never two dots.
        assert_eq!(free_name(&tmp, "写真.jpg", false, "{name} ({n}){ext}"), "写真 (1).jpg");
        assert_eq!(free_name(&tmp, ".gitignore", false, "{name} ({n})"), ".gitignore (1)");
        assert_eq!(free_name(&tmp, "a.tar.gz", false, "{name} ({n})"), "a.tar (1).gz");
        assert_eq!(free_name(&tmp, "noext", false, "{name}_{n}"), "noext_1");
        // Without {n} the default is used.
        assert_eq!(free_name(&tmp, "写真.jpg", false, "{name}"), "写真 (1).jpg");
        let _ = fs::remove_dir_all(&tmp);
    }
}
