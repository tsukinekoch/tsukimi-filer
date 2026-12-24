use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::dirsize::{dir_size, DirSize};
use crate::error::{Error, IoContext, Result};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::journal::{Actor, Journal, JournalEntry, Op, RenamePair};
use crate::rename::{apply_batch, check_batch, validate_name};
use crate::search::{self, SearchResult};
use crate::scope::Scope;
use crate::trash::Trash;
use crate::transfer::{
    copy_tree, free_name, is_cross_device, is_inside, measure, remove_tree, Conflict, Plan, Progress,
    Reporter, TransferMode, TransferRecord,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
    Other,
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

/// Result of [`Engine::transfer`].
#[derive(Debug, Clone, Serialize)]
pub struct TransferOutcome {
    /// The journal entry (None when nothing was transferred).
    pub entry: Option<JournalEntry>,
    pub done: usize,
    pub skipped: Vec<PathBuf>,
    pub errors: Vec<(PathBuf, String)>,
    pub cancelled: bool,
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
        let dir = self.scope.existing(dir)?;
        let mut out = Vec::new();
        for entry in fs::read_dir(&dir).at(&dir)? {
            let entry = entry.at(&dir)?;
            out.push(info(entry.path(), entry.metadata().ok()));
        }
        out.sort_by(|a, b| {
            (a.kind != EntryKind::Dir, a.name.to_lowercase())
                .cmp(&(b.kind != EntryKind::Dir, b.name.to_lowercase()))
        });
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
        let root = self.scope.existing(root)?;
        Ok(search::search(&root, query, limit, cancel))
    }

    pub fn history(&self) -> Result<Vec<JournalEntry>> {
        self.journal.entries()
    }

    // ---- changes (all journaled) ----------------------------------------

    pub fn mkdir(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_target(path)?;
        fs::create_dir(&path).at(&path)?;
        self.journal.record(actor, Op::Mkdir { path: display(&path) })
    }

    pub fn move_path(&self, from: &Path, to: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let from = self.writable_existing(from)?;
        let to = self.writable_target(to)?;
        move_any(&from, &to)?;
        self.journal.record(actor, Op::Move { from: display(&from), to: display(&to) })
    }

    pub fn copy(&self, from: &Path, to: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let from = self.scope.existing(from)?;
        let to = self.writable_target(to)?;
        copy_any(&from, &to)?;
        self.journal.record(actor, Op::Copy { from: display(&from), to: display(&to) })
    }

    pub fn trash(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_existing(path)?;
        let trash_id = self.trash.put(&path)?;
        self.journal.record(actor, Op::Trash { path: display(&path), trash_id })
    }

    /// What a transfer into `dest_dir` would run into, so the person can be
    /// asked once before anything starts.
    pub fn plan_transfer(&self, sources: &[PathBuf], dest_dir: &Path) -> Result<Plan> {
        let dest = self.scope.existing(dest_dir)?;
        let mut conflicts = Vec::new();
        let mut resolved = Vec::new();
        for src in sources {
            let src = self.scope.existing(src)?;
            if let Some(name) = src.file_name() {
                if src.parent() != Some(dest.as_path()) && dest.join(name).symlink_metadata().is_ok() {
                    conflicts.push(name.to_string_lossy().into_owned());
                }
            }
            resolved.push(src);
        }
        let (total_bytes, total_files) = measure(&resolved, &AtomicBool::new(false));
        Ok(Plan { conflicts, total_bytes, total_files })
    }

    /// Copy or move `sources` into `dest_dir`. Runs without holding the
    /// engine lock (so other changes are not blocked by a long copy) and
    /// journals everything that finished as one undoable entry. Stops
    /// cleanly when `cancel` is set: the item being copied is removed, the
    /// finished ones stay and are journaled.
    #[allow(clippy::too_many_arguments)]
    pub fn transfer(
        &self,
        sources: &[PathBuf],
        dest_dir: &Path,
        mode: TransferMode,
        conflict: &Conflict,
        actor: Actor,
        cancel: &AtomicBool,
        sink: &(dyn Fn(&Progress) + Sync),
    ) -> Result<TransferOutcome> {
        let dest = self.guard_data_dir(self.scope.existing(dest_dir)?)?;
        if !dest.is_dir() {
            return Err(Error::InvalidPath(display(&dest)));
        }
        let mut srcs = Vec::new();
        for s in sources {
            srcs.push(match mode {
                TransferMode::Move => self.writable_existing(s)?,
                TransferMode::Copy => self.scope.existing(s)?,
            });
        }
        let (total_bytes, total_files) = measure(&srcs, cancel);
        let mut rep = Reporter::new(Progress { total_bytes, total_files, ..Default::default() }, sink);
        rep.tick(true);

        let mut out = TransferOutcome { entry: None, done: 0, skipped: vec![], errors: vec![], cancelled: false };
        let mut records = Vec::new();
        for src in &srcs {
            if cancel.load(Ordering::Relaxed) {
                out.cancelled = true;
                break;
            }
            let Some(name) = src.file_name().map(|n| n.to_string_lossy().into_owned()) else { continue };
            let is_dir = src.is_dir();
            let same_folder = src.parent() == Some(dest.as_path());
            if is_dir && is_inside(&dest, src) {
                out.errors.push((display(src), Error::IntoItself(display(src)).to_string()));
                continue;
            }
            if same_folder && mode == TransferMode::Move {
                out.skipped.push(display(src));
                continue;
            }
            let mut target = dest.join(&name);
            let mut replaced_trash_id = None;
            if target.symlink_metadata().is_ok() {
                let policy = if same_folder { &Conflict::default() } else { conflict };
                match policy {
                    Conflict::Skip => {
                        out.skipped.push(display(src));
                        continue;
                    }
                    Conflict::KeepBoth { template } => target = dest.join(free_name(&dest, &name, is_dir, template)),
                    Conflict::Replace => match self.trash.put(&target) {
                        Ok(id) => replaced_trash_id = Some(id),
                        Err(e) => {
                            out.errors.push((display(src), e.to_string()));
                            continue;
                        }
                    },
                }
            }

            // Ok(leftover) = done; leftover is an error that did not lose data
            // (a cross-drive move whose source could not be fully removed).
            let result: Result<Option<String>> = match mode {
                TransferMode::Copy => copy_tree(src, &target, &mut rep, cancel).map(|()| None),
                TransferMode::Move => match fs::rename(src, &target) {
                    Ok(()) => {
                        let (b, f) = measure(std::slice::from_ref(&target), &AtomicBool::new(false));
                        rep.progress.done_bytes += b;
                        rep.progress.done_files += f;
                        rep.tick(false);
                        Ok(None)
                    }
                    Err(e) if is_cross_device(&e) => copy_tree(src, &target, &mut rep, cancel)
                        .map(|()| remove_tree(src).err().map(|e| format!("移動先には全部コピーしたが、元の場所に一部が残った: {e}"))),
                    Err(e) => Err(e).at(src),
                },
            };
            match result {
                Ok(leftover) => {
                    out.done += 1;
                    if let Some(msg) = leftover {
                        out.errors.push((display(src), msg));
                    }
                    records.push(TransferRecord { from: display(src), to: display(&target), replaced_trash_id });
                }
                Err(e) => {
                    // The source is untouched here; take back the half-made
                    // copy and put back whatever was moved aside.
                    if target.symlink_metadata().is_ok() {
                        let _ = remove_tree(&target);
                    }
                    if let Some(id) = replaced_trash_id {
                        let _ = self.trash.restore(&id);
                    }
                    if matches!(e, Error::Cancelled) {
                        out.cancelled = true;
                        break;
                    }
                    out.errors.push((display(src), e.to_string()));
                }
            }
        }
        rep.progress.current = None;
        if !out.cancelled {
            // Skipped and failed items count as handled.
            rep.progress.done_bytes = rep.progress.total_bytes;
            rep.progress.done_files = rep.progress.total_files;
        }
        rep.tick(true);
        if !records.is_empty() {
            let _lock = self.lock()?;
            out.entry = Some(self.journal.record(actor, Op::Transfer { mode, items: records })?);
        }
        Ok(out)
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
            .map(|(f, t)| RenamePair { from: display(f), to: display(t) })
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
        match &target.op {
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
                let back: Vec<_> = pairs.iter().map(|p| (p.to.clone(), p.from.clone())).collect();
                check_batch(&back)?;
                apply_batch(&back)?;
            }
            Op::Transfer { mode, items } => {
                for it in items.iter().rev() {
                    match mode {
                        TransferMode::Copy => {
                            self.trash.put(&it.to)?;
                        }
                        TransferMode::Move => {
                            ensure_free(&it.from)?;
                            move_any(&it.to, &it.from)?;
                        }
                    }
                    if let Some(id) = &it.replaced_trash_id {
                        self.trash.restore(id)?;
                    }
                }
            }
            Op::Undo { .. } => return Err(Error::NotUndoable(id.to_owned())),
        }
        self.journal.record(
            actor,
            Op::Undo {
                target: id.to_owned(),
            },
        )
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
        self.guard_data_dir(self.scope.existing(path)?)
    }

    fn writable_target(&self, path: &Path) -> Result<PathBuf> {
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
