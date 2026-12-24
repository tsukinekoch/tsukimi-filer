use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::dirsize::{dir_size, DirSize};
use crate::error::{Error, IoContext, Result};
use std::sync::atomic::AtomicBool;

use crate::archive;
use crate::journal::{Actor, Journal, JournalEntry, Op, RenamePair};
use crate::rename::{apply_batch, check_batch, validate_name};
use crate::scope::Scope;
use crate::search::{self, SearchFilter, SearchResult};
use crate::trash::Trash;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

/// One file or folder of a paste or a drop.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, serde::Deserialize)]
pub struct TransferItem {
    pub from: PathBuf,
    pub to: PathBuf,
    /// Send what is already at `to` to the trash first.
    #[serde(default)]
    pub replace: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferMode {
    Copy,
    Move,
}

/// What a transfer did. Items that failed are listed; the rest were done
/// and are undone together through `entry`.
#[derive(Debug, Clone, Serialize)]
pub struct TransferReport {
    pub entry: Option<JournalEntry>,
    pub done: usize,
    pub failed: Vec<TransferFailure>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TransferFailure {
    pub from: PathBuf,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EntryInfo {
    pub name: String,
    pub path: PathBuf,
    pub kind: EntryKind,
    /// File length in bytes. `None` for folders: use [`Engine::size`].
    pub size: Option<u64>,
    pub modified_unix_ms: Option<u64>,
}

/// The one place where files are changed. Front ends never call `std::fs`
/// to mutate anything themselves.
pub struct Engine {
    scope: Scope,
    journal: Journal,
    trash: Trash,
    data_dir: PathBuf,
}

impl Engine {
    /// `data_dir` holds the journal and the trash. It is protected: no
    /// operation may move, copy into or trash anything inside it.
    pub fn open(data_dir: &Path, scope: Scope) -> Result<Self> {
        fs::create_dir_all(data_dir).at(data_dir)?;
        let data_dir = data_dir.canonicalize().at(data_dir)?;
        Ok(Self {
            journal: Journal::open(data_dir.join("journal.jsonl"))?,
            trash: Trash::open(data_dir.join("trash"))?,
            scope,
            data_dir,
        })
    }

    pub fn journal_path(&self) -> &Path {
        self.journal.path()
    }

    // ---- read-only -------------------------------------------------------

    pub fn list(&self, dir: &Path) -> Result<Vec<EntryInfo>> {
        if !dir.is_dir() {
            if let Some((zip, inner)) = archive::split(dir) {
                let zip = self.scope.existing(&zip)?;
                let mut virtual_dir = display(&zip);
                virtual_dir.extend(inner.split('/').filter(|s| !s.is_empty()));
                let mut out = archive::list(&zip, &inner, &virtual_dir)?;
                sort_entries(&mut out);
                return Ok(out);
            }
        }
        let dir = self.scope.existing(dir)?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&dir).at(&dir)? {
            let entry = entry.at(&dir)?;
            out.push(info(entry.path(), entry.metadata().ok()));
        }
        sort_entries(&mut out);
        Ok(out)
    }

    pub fn stat(&self, path: &Path) -> Result<EntryInfo> {
        let path = self.scope.existing(path)?;
        let meta = fs::symlink_metadata(&path).at(&path)?;
        Ok(info(path, Some(meta)))
    }

    pub fn size(&self, path: &Path) -> Result<DirSize> {
        Ok(dir_size(&self.scope.existing(path)?))
    }

    /// Name search below `root`. Set `cancel` from another thread to stop
    /// early (for example when the person types a newer query).
    pub fn search(
        &self,
        root: &Path,
        query: &str,
        limit: usize,
        cancel: &AtomicBool,
    ) -> Result<SearchResult> {
        self.search_with(root, query, &SearchFilter::default(), limit, cancel)
    }

    /// [`Engine::search`] with extra conditions (type, date, size, contents).
    pub fn search_with(
        &self,
        root: &Path,
        query: &str,
        filter: &SearchFilter,
        limit: usize,
        cancel: &AtomicBool,
    ) -> Result<SearchResult> {
        let root = self.scope.existing(root)?;
        Ok(search::search(&root, query, filter, limit, cancel))
    }

    /// How many characters (UTF-16 units, as Windows counts) the longest
    /// path inside `path` adds to it: 0 for a file. Used to warn before a
    /// copy or move makes paths that Explorer cannot open. Stops counting
    /// after 200 000 entries.
    pub fn longest_inside(&self, path: &Path) -> Result<usize> {
        let path = self.scope.existing(path)?;
        let mut longest = 0;
        let mut seen = 0usize;
        let mut stack = vec![(path, 0usize)];
        while let Some((dir, len)) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                seen += 1;
                if seen > 200_000 {
                    return Ok(longest);
                }
                let l = len + 1 + e.file_name().to_string_lossy().encode_utf16().count();
                longest = longest.max(l);
                if e.file_type().is_ok_and(|t| t.is_dir()) {
                    stack.push((e.path(), l));
                }
            }
        }
        Ok(longest)
    }

    /// Compare two folders (read only). See [`crate::Comparison`].
    pub fn compare(
        &self,
        left: &Path,
        right: &Path,
        limit: usize,
        cancel: &AtomicBool,
    ) -> Result<crate::Comparison> {
        let left = self.scope.existing(left)?;
        let right = self.scope.existing(right)?;
        Ok(crate::compare::compare(&left, &right, limit, cancel))
    }

    /// Unpack a whole zip archive into a new folder `to`, as one undoable
    /// step (undo sends the folder to the trash).
    pub fn extract_all(&self, zip: &Path, to: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let zip = self.scope.existing(zip)?;
        let to = self.writable_target(to)?;
        archive::extract(&zip, "", &to)?;
        self.journal.record(
            actor,
            Op::Copy {
                from: display(&zip),
                to: display(&to),
            },
        )
    }

    /// Unpack one entry of a zip (a file) to a scratch folder so it can be
    /// opened in its own app. Not journaled: the copy is throw-away.
    pub fn extract_for_open(&self, path: &Path, scratch: &Path) -> Result<PathBuf> {
        let (zip, inner) =
            in_archive(path).ok_or_else(|| Error::InvalidPath(path.to_path_buf()))?;
        let zip = self.scope.existing(&zip)?;
        let name = path
            .file_name()
            .ok_or_else(|| Error::InvalidPath(path.to_path_buf()))?;
        let dir = scratch.join(format!(
            "{:x}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.as_nanos())
        ));
        let to = dir.join(name);
        archive::extract(&zip, &inner, &to)?;
        Ok(to)
    }

    pub fn history(&self) -> Result<Vec<JournalEntry>> {
        self.journal.entries()
    }

    // ---- changes (all journaled) ----------------------------------------

    pub fn mkdir(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_target(path)?;
        fs::create_dir(&path).at(&path)?;
        self.journal.record(
            actor,
            Op::Mkdir {
                path: display(&path),
            },
        )
    }

    /// Make a folder and folders inside it (from a template) as one
    /// undoable step. `inner` are relative paths such as "01_図面/元データ";
    /// parents are made before children. If any folder cannot be made,
    /// those already made are removed again and nothing is recorded.
    pub fn mkdir_tree(&self, base: &Path, inner: &[String], actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let base = self.writable_target(base)?;
        let mut rels: Vec<PathBuf> = Vec::new();
        for r in inner {
            let rel = PathBuf::from(r.replace('\\', "/"));
            let plain = rel
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)));
            if !plain || rel.as_os_str().is_empty() {
                return Err(Error::InvalidPath(PathBuf::from(r)));
            }
            rels.push(rel);
        }
        rels.sort_by_key(|r| r.components().count());
        rels.dedup();
        let mut made: Vec<PathBuf> = Vec::new();
        let result = (|| -> Result<()> {
            fs::create_dir(&base).at(&base)?;
            made.push(base.clone());
            for rel in &rels {
                let p = base.join(rel);
                if p.is_dir() {
                    continue;
                }
                fs::create_dir(&p).at(&p)?;
                made.push(p);
            }
            Ok(())
        })();
        if let Err(e) = result {
            for p in made.iter().rev() {
                let _ = fs::remove_dir(p);
            }
            return Err(e);
        }
        self.journal.record(
            actor,
            Op::Batch {
                steps: made
                    .iter()
                    .map(|p| Op::Mkdir { path: display(p) })
                    .collect(),
            },
        )
    }

    pub fn move_path(&self, from: &Path, to: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let from = self.writable_existing(from)?;
        let to = self.writable_target(to)?;
        move_any(&from, &to)?;
        self.journal.record(
            actor,
            Op::Move {
                from: display(&from),
                to: display(&to),
            },
        )
    }

    pub fn copy(&self, from: &Path, to: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let from = self.scope.existing(from)?;
        let to = self.writable_target(to)?;
        copy_any(&from, &to)?;
        self.journal.record(
            actor,
            Op::Copy {
                from: display(&from),
                to: display(&to),
            },
        )
    }

    /// Copy or move many items as one undoable step. An item that fails
    /// (it vanished, its target is taken, a folder would go inside itself)
    /// is reported and the others still go ahead.
    pub fn transfer(
        &self,
        mode: TransferMode,
        items: &[TransferItem],
        actor: Actor,
    ) -> Result<TransferReport> {
        let _lock = self.lock()?;
        let mut steps = Vec::new();
        let mut failed = Vec::new();
        let mut done = 0;
        for item in items {
            match self.transfer_one(mode, item, &mut steps) {
                Ok(()) => done += 1,
                Err(e) => failed.push(TransferFailure {
                    from: item.from.clone(),
                    error: e.to_string(),
                }),
            }
        }
        let entry = if steps.is_empty() {
            None
        } else {
            Some(self.journal.record(actor, Op::Batch { steps })?)
        };
        Ok(TransferReport {
            entry,
            done,
            failed,
        })
    }

    fn transfer_one(
        &self,
        mode: TransferMode,
        item: &TransferItem,
        steps: &mut Vec<Op>,
    ) -> Result<()> {
        if in_archive(&item.to).is_some() {
            return Err(Error::InsideArchive(item.to.clone()));
        }
        if let Some((zip, inner)) = in_archive(&item.from) {
            // Copying out of a zip extracts; nothing inside it can move.
            if mode == TransferMode::Move {
                return Err(Error::InsideArchive(item.from.clone()));
            }
            let zip = self.scope.existing(&zip)?;
            let to = self.guard_data_dir(self.scope.target(&item.to)?)?;
            if item.replace && fs::symlink_metadata(&to).is_ok() {
                let trash_id = self.trash.put(&to)?;
                steps.push(Op::Trash {
                    path: display(&to),
                    trash_id,
                });
            }
            ensure_free(&to)?;
            archive::extract(&zip, &inner, &to)?;
            steps.push(Op::Copy {
                from: item.from.clone(),
                to: display(&to),
            });
            return Ok(());
        }
        let from = match mode {
            TransferMode::Move => self.writable_existing(&item.from)?,
            TransferMode::Copy => self.scope.existing(&item.from)?,
        };
        let to = self.guard_data_dir(self.scope.target(&item.to)?)?;
        if to == from {
            return Ok(()); // moving onto itself: nothing to do
        }
        if to.starts_with(&from) {
            return Err(Error::IntoItself(from));
        }
        if item.replace && fs::symlink_metadata(&to).is_ok() {
            let trash_id = self.trash.put(&to)?;
            steps.push(Op::Trash {
                path: display(&to),
                trash_id,
            });
        }
        ensure_free(&to)?;
        match mode {
            TransferMode::Copy => {
                if let Err(e) = copy_any(&from, &to) {
                    // Do not leave half a folder behind.
                    let _ = remove_any(&to);
                    return Err(e);
                }
                steps.push(Op::Copy {
                    from: display(&from),
                    to: display(&to),
                });
            }
            TransferMode::Move => {
                move_any(&from, &to)?;
                steps.push(Op::Move {
                    from: display(&from),
                    to: display(&to),
                });
            }
        }
        Ok(())
    }

    pub fn trash(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_existing(path)?;
        let trash_id = self.trash.put(&path)?;
        self.journal.record(
            actor,
            Op::Trash {
                path: display(&path),
                trash_id,
            },
        )
    }

    /// Rename many entries inside their own folders as one undoable step.
    /// `items` are (existing path, new file name). Unchanged names are
    /// skipped. Nothing is touched unless the whole batch is valid.
    pub fn rename_batch(&self, items: &[(PathBuf, String)], actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let mut pairs = Vec::new();
        for (path, new_name) in items {
            validate_name(new_name)?;
            let from = self.writable_existing(path)?;
            let to = from.with_file_name(new_name);
            if from.file_name() != to.file_name() {
                pairs.push((from, to));
            }
        }
        check_batch(&pairs)?;
        apply_batch(&pairs)?;
        let pairs = pairs
            .iter()
            .map(|(f, t)| RenamePair {
                from: display(f),
                to: display(t),
            })
            .collect();
        self.journal.record(actor, Op::RenameBatch { pairs })
    }

    /// Reverse one journal entry. The reversal is itself journaled.
    pub fn undo(&self, id: &str, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        self.undo_locked(id, actor)
    }

    fn undo_locked(&self, id: &str, actor: Actor) -> Result<JournalEntry> {
        let entries = self.journal.entries()?;
        let target = entries
            .iter()
            .find(|e| e.id == id)
            .ok_or_else(|| Error::EntryNotFound(id.to_owned()))?;
        if entries
            .iter()
            .any(|e| matches!(&e.op, Op::Undo { target } if target == id))
        {
            return Err(Error::NotUndoable(id.to_owned()));
        }
        if matches!(target.op, Op::Undo { .. }) {
            return Err(Error::NotUndoable(id.to_owned()));
        }
        self.reverse(&target.op)?;
        self.journal.record(
            actor,
            Op::Undo {
                target: id.to_owned(),
            },
        )
    }

    fn reverse(&self, op: &Op) -> Result<()> {
        match op {
            Op::Mkdir { path } => fs::remove_dir(path).at(path)?,
            Op::Move { from, to } => {
                ensure_free(from)?;
                move_any(to, from)?;
            }
            // Undoing a copy sends the copy to the trash, so even the undo
            // can be taken back by hand.
            Op::Copy { to, .. } => {
                self.trash.put(to)?;
            }
            Op::Trash { trash_id, .. } => {
                self.trash.restore(trash_id)?;
            }
            Op::RenameBatch { pairs } => {
                let back: Vec<_> = pairs
                    .iter()
                    .map(|p| (p.to.clone(), p.from.clone()))
                    .collect();
                check_batch(&back)?;
                apply_batch(&back)?;
            }
            Op::Batch { steps } => {
                for step in steps.iter().rev() {
                    self.reverse(step)?;
                }
            }
            Op::Undo { .. } => {}
        }
        Ok(())
    }

    /// Undo the most recent change that has not been undone yet, whoever
    /// made it.
    pub fn undo_last(&self, actor: Actor) -> Result<JournalEntry> {
        self.undo_last_where(actor, |_| true)
    }

    /// Undo the most recent change made by `by` that has not been undone
    /// yet. An agent uses this so that its "undo" never reverses what the
    /// person (or another agent) did in the meantime.
    pub fn undo_last_by(&self, by: &Actor, actor: Actor) -> Result<JournalEntry> {
        self.undo_last_where(actor, |e| &e.actor == by)
    }

    fn undo_last_where(
        &self,
        actor: Actor,
        pick: impl Fn(&JournalEntry) -> bool,
    ) -> Result<JournalEntry> {
        // Find and undo under one lock, so two front ends pressing undo at
        // the same moment cannot both pick the same entry.
        let _lock = self.lock()?;
        let entries = self.journal.entries()?;
        let undone: Vec<&str> = entries
            .iter()
            .filter_map(|e| match &e.op {
                Op::Undo { target } => Some(target.as_str()),
                _ => None,
            })
            .collect();
        let last = entries
            .iter()
            .rev()
            .find(|e| {
                !matches!(e.op, Op::Undo { .. }) && !undone.contains(&e.id.as_str()) && pick(e)
            })
            .ok_or_else(|| Error::EntryNotFound("nothing to undo".into()))?;
        self.undo_locked(&last.id.clone(), actor)
    }

    /// Serialize changes across every process that shares this data folder
    /// (the GUI, the CLI and MCP servers). The lock is released when the
    /// returned handle is dropped. Without it, two processes could undo the
    /// same entry at once and reverse it twice.
    fn lock(&self) -> Result<File> {
        let path = self.data_dir.join("lock");
        let file = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .at(&path)?;
        file.lock().at(&path)?;
        Ok(file)
    }

    fn writable_existing(&self, path: &Path) -> Result<PathBuf> {
        if in_archive(path).is_some() {
            return Err(Error::InsideArchive(path.to_path_buf()));
        }
        self.guard_data_dir(self.scope.existing(path)?)
    }

    fn writable_target(&self, path: &Path) -> Result<PathBuf> {
        if in_archive(path).is_some() {
            return Err(Error::InsideArchive(path.to_path_buf()));
        }
        let path = self.guard_data_dir(self.scope.target(path)?)?;
        ensure_free(&path)?;
        Ok(path)
    }

    /// Nobody, human or agent, may damage the journal or the trash through
    /// the engine: that would make the damage itself impossible to undo.
    fn guard_data_dir(&self, path: PathBuf) -> Result<PathBuf> {
        if path.starts_with(&self.data_dir) || self.data_dir.starts_with(&path) {
            Err(Error::OutOfScope(path))
        } else {
            Ok(path)
        }
    }
}

/// Paths are resolved in Windows' verbatim form (`\\?\C:\...`) so that
/// long paths work and comparisons are exact; people and agents read the
/// ordinary form whenever it is representable.
fn sort_entries(out: &mut [EntryInfo]) {
    out.sort_by(|a, b| {
        (a.kind != EntryKind::Dir, a.name.to_lowercase())
            .cmp(&(b.kind != EntryKind::Dir, b.name.to_lowercase()))
    });
}

/// A path inside a zip archive (not the archive itself), as (zip, inner).
fn in_archive(path: &Path) -> Option<(PathBuf, String)> {
    if path.exists() {
        return None;
    }
    archive::split(path).filter(|(_, inner)| !inner.is_empty())
}

fn display(path: &Path) -> PathBuf {
    dunce::simplified(path).to_owned()
}

fn ensure_free(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(Error::AlreadyExists(path.to_owned())),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e).at(path),
    }
}

pub(crate) fn info(path: PathBuf, meta: Option<fs::Metadata>) -> EntryInfo {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let kind = match &meta {
        Some(m) if m.is_symlink() => EntryKind::Symlink,
        Some(m) if m.is_dir() => EntryKind::Dir,
        Some(m) if m.is_file() => EntryKind::File,
        _ => EntryKind::Other,
    };
    EntryInfo {
        name,
        path: display(&path),
        size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()),
        modified_unix_ms: meta
            .as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64),
        kind,
    }
}

/// Rename, falling back to copy + delete when the target is on another drive.
pub(crate) fn move_any(from: &Path, to: &Path) -> Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::CrossesDevices => {
            copy_any(from, to)?;
            remove_any(from)
        }
        Err(e) => Err(e).at(from),
    }
}

fn copy_any(from: &Path, to: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(from).at(from)?;
    if meta.is_dir() {
        fs::create_dir(to).at(to)?;
        for entry in fs::read_dir(from).at(from)? {
            let entry = entry.at(from)?;
            copy_any(&entry.path(), &to.join(entry.file_name()))?;
        }
        Ok(())
    } else if meta.is_symlink() {
        copy_link(from, to)
    } else {
        fs::copy(from, to).map(|_| ()).at(from)
    }
}

#[cfg(unix)]
fn copy_link(from: &Path, to: &Path) -> Result<()> {
    let target = fs::read_link(from).at(from)?;
    std::os::unix::fs::symlink(target, to).at(to)
}

#[cfg(windows)]
fn copy_link(from: &Path, to: &Path) -> Result<()> {
    // Copying a link as a link needs privileges on Windows; skip it rather
    // than silently copying whatever it points at.
    let _ = to;
    Err(Error::InvalidPath(from.to_owned()))
}

fn remove_any(path: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(path).at(path)?;
    if meta.is_dir() && !meta.is_symlink() {
        fs::remove_dir_all(path).at(path)
    } else {
        fs::remove_file(path).at(path)
    }
}
