use std::fs::{self, File, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::dirsize::{dir_size, DirSize};
use crate::error::{Error, IoContext, Result};
use std::sync::atomic::{AtomicBool, Ordering};

use crate::journal::{Actor, Journal, JournalEntry, CreateHow, Op, RenamePair};
use crate::rename::{apply_batch, check_batch, validate_name};
use crate::search::{self, SearchResult};
use crate::scope::Scope;
use crate::trash::{Trash, TrashItem};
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
    pub created_unix_ms: Option<u64>,
    /// Dotfiles, and files with the Windows hidden or system attribute.
    pub hidden: bool,
    /// Cloud files (OneDrive and others): "online" when only in the cloud,
    /// "pinned" when set to always stay on this PC.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cloud: Option<&'static str>,
}

/// The start of a file as text, for the preview pane.
#[derive(Debug, Clone, Serialize)]
pub struct TextPeek {
    pub text: String,
    /// The file is longer than what was read.
    pub truncated: bool,
    /// Looks like a binary file (no text shown).
    pub binary: bool,
    pub encoding: &'static str,
}

/// Result of [`Engine::compress`] and [`Engine::extract`].
#[derive(Debug, Clone, Serialize)]
pub struct ArchiveOutcome {
    pub entry: Option<JournalEntry>,
    /// The zip that was written, or the folder that was extracted into.
    pub output: PathBuf,
    pub cancelled: bool,
    /// Entries skipped because their names would escape the folder.
    pub skipped: Vec<String>,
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
            if self.scope.is_hidden(&entry.path()) {
                continue;
            }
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

    /// Read at most `max` bytes of a file as text (UTF-8, UTF-16 with BOM,
    /// or Shift_JIS).
    pub fn peek_text(&self, path: &Path, max: usize) -> Result<TextPeek> {
        use std::io::Read;
        let path = self.scope.existing(path)?;
        let mut f = File::open(&path).at(&path)?;
        let len = f.metadata().at(&path)?.len();
        let mut buf = Vec::with_capacity(max.min(len as usize));
        f.by_ref().take(max as u64).read_to_end(&mut buf).at(&path)?;
        let truncated = (buf.len() as u64) < len;
        Ok(decode_text(&buf, truncated))
    }

    pub fn size(&self, path: &Path) -> Result<DirSize> {
        Ok(dir_size(&self.scope.whole(self.scope.existing(path)?)?))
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
        self.search_local(root, query, limit, 0, cancel)
    }

    /// [`Engine::search`] with date words ("today", "2026-12-24") in a
    /// local time zone `offset_min` minutes ahead of UTC.
    pub fn search_local(
        &self,
        root: &Path,
        query: &str,
        limit: usize,
        offset_min: i64,
        cancel: &AtomicBool,
    ) -> Result<SearchResult> {
        let root = self.scope.existing(root)?;
        Ok(search::search(&root, query, limit, offset_min, &self.scope.hidden(), cancel))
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
        let from = self.scope.whole(self.scope.existing(from)?)?;
        let to = self.writable_target(to)?;
        if let Err(e) = copy_any(&from, &to) {
            // Take back the half-made copy (the source is untouched).
            if to.symlink_metadata().is_ok() {
                let _ = remove_tree(&to);
            }
            return Err(e);
        }
        self.journal.record(actor, Op::Copy { from: display(&from), to: display(&to) })
    }

    pub fn trash(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_existing(path)?;
        let trash_id = self.trash.put(&path)?;
        self.journal.record(actor, Op::Trash { path: display(&path), trash_id })
    }

    /// Make something new at `path` with `make` (which must create exactly
    /// that path), and journal it so undo sends it to the trash.
    pub fn create_with(
        &self,
        path: &Path,
        actor: Actor,
        make: impl FnOnce(&Path) -> std::io::Result<()>,
    ) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let path = self.writable_target(path)?;
        make(&path).at(&path)?;
        self.journal.record(actor, Op::Create { path: display(&path), how: None })
    }

    /// A new empty file.
    pub fn create_file(&self, path: &Path, actor: Actor) -> Result<JournalEntry> {
        self.create_with(path, actor, |p| File::create_new(p).map(drop))
    }

    /// Zip `sources` (all in one folder). Without `dest_zip`, the zip is
    /// named after the first source, next to it, numbered if taken.
    pub fn compress(
        &self,
        sources: &[PathBuf],
        dest_zip: Option<&Path>,
        actor: Actor,
        cancel: &AtomicBool,
        sink: &(dyn Fn(&Progress) + Sync),
    ) -> Result<ArchiveOutcome> {
        self.compress_as(sources, dest_zip, "zip", actor, cancel, sink)
    }

    /// Like [`Engine::compress`]; `format` ("zip" or "7z") names the
    /// default output. A given `dest` decides by its own extension.
    pub fn compress_as(
        &self,
        sources: &[PathBuf],
        dest_zip: Option<&Path>,
        format: &str,
        actor: Actor,
        cancel: &AtomicBool,
        sink: &(dyn Fn(&Progress) + Sync),
    ) -> Result<ArchiveOutcome> {
        let ext = if format == "7z" { "7z" } else { "zip" };
        let mut srcs = Vec::new();
        for s in sources {
            srcs.push(self.scope.whole(self.scope.existing(s)?)?);
        }
        let first = srcs.first().ok_or_else(|| Error::InvalidPath(PathBuf::new()))?;
        let out = match dest_zip {
            Some(p) => self.writable_target(p)?,
            None => {
                let dir = first.parent().ok_or_else(|| Error::InvalidPath(display(first)))?;
                let stem = match first.is_dir() {
                    true => first.file_name().unwrap_or_default().to_string_lossy().into_owned(),
                    false => crate::transfer::split_name(&first.file_name().unwrap_or_default().to_string_lossy(), false).0.to_owned(),
                };
                let name = crate::transfer::name_or_free(dir, &format!("{stem}.{ext}"), false);
                self.writable_target(&dir.join(name))?
            }
        };
        let mut rep = Reporter::new(Progress::default(), sink);
        match crate::archive::compress(&srcs, &out, &mut rep, cancel) {
            Ok(()) => {}
            Err(Error::Cancelled) => return Ok(ArchiveOutcome { entry: None, output: display(&out), cancelled: true, skipped: vec![] }),
            Err(e) => return Err(e),
        }
        rep.tick(true);
        let _lock = self.lock()?;
        let entry = self.journal.record(actor, Op::Create { path: display(&out), how: Some(CreateHow::Compress) })?;
        Ok(ArchiveOutcome { entry: Some(entry), output: display(&out), cancelled: false, skipped: vec![] })
    }

    /// Extract a zip into a new folder. Without `dest_dir`, the folder is
    /// named after the zip, next to it, numbered if taken.
    pub fn extract(
        &self,
        archive: &Path,
        dest_dir: Option<&Path>,
        actor: Actor,
        cancel: &AtomicBool,
        sink: &(dyn Fn(&Progress) + Sync),
    ) -> Result<ArchiveOutcome> {
        let archive = self.scope.existing(archive)?;
        let out = match dest_dir {
            Some(p) => self.writable_target(p)?,
            None => {
                let dir = archive.parent().ok_or_else(|| Error::InvalidPath(display(&archive)))?;
                let file = archive.file_name().unwrap_or_default().to_string_lossy().into_owned();
                let stem = crate::archive::archive_stem(&file).to_owned();
                let name = crate::transfer::name_or_free(dir, &stem, true);
                self.writable_target(&dir.join(name))?
            }
        };
        let mut rep = Reporter::new(Progress::default(), sink);
        let skipped = match crate::archive::extract(&archive, &out, &mut rep, cancel) {
            Ok(s) => s,
            Err(Error::Cancelled) => return Ok(ArchiveOutcome { entry: None, output: display(&out), cancelled: true, skipped: vec![] }),
            Err(e) => return Err(e),
        };
        rep.tick(true);
        let _lock = self.lock()?;
        let entry = self.journal.record(actor, Op::Create { path: display(&out), how: Some(CreateHow::Extract) })?;
        Ok(ArchiveOutcome { entry: Some(entry), output: display(&out), cancelled: false, skipped })
    }

    /// What a transfer into `dest_dir` would run into, so the person can be
    /// asked once before anything starts.
    pub fn plan_transfer(&self, sources: &[PathBuf], dest_dir: &Path) -> Result<Plan> {
        let dest = self.scope.existing(dest_dir)?;
        let mut conflicts = Vec::new();
        let mut clashes = Vec::new();
        let mut resolved = Vec::new();
        for src in sources {
            let src = self.scope.existing(src)?;
            if let Some(name) = src.file_name() {
                if src.parent() != Some(dest.as_path()) && dest.join(name).symlink_metadata().is_ok() {
                    conflicts.push(name.to_string_lossy().into_owned());
                    clashes.push(crate::transfer::Clash {
                        name: name.to_string_lossy().into_owned(),
                        incoming: crate::transfer::Side::of(&src),
                        existing: crate::transfer::Side::of(&dest.join(name)),
                    });
                }
            }
            resolved.push(src);
        }
        let (total_bytes, total_files) = measure(&resolved, &AtomicBool::new(false));
        Ok(Plan { conflicts, clashes, total_bytes, total_files })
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
                TransferMode::Copy => self.scope.whole(self.scope.existing(s)?)?,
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
                TransferMode::Copy => copy_tree(src, &target, &mut rep, cancel, false).map(|()| None),
                TransferMode::Move => match fs::rename(src, &target) {
                    Ok(()) => {
                        let (b, f) = measure(std::slice::from_ref(&target), &AtomicBool::new(false));
                        rep.progress.done_bytes += b;
                        rep.progress.done_files += f;
                        rep.tick(false);
                        Ok(None)
                    }
                    Err(e) if is_cross_device(&e) => copy_tree(src, &target, &mut rep, cancel, true)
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
            .any(|e| matches!(&e.op, Op::Undo { target, .. } if target == id))
        {
            return Err(Error::NotUndoable(id.to_owned()));
        }
        let mut trashed = Vec::new();
        self.undo_op(id, &target.op, &mut trashed)?;
        self.journal.record(actor, Op::Undo { target: id.to_owned(), trashed })
    }

    /// Reverse `op`. Whatever goes to the trash is pushed onto `trashed`.
    fn undo_op(&self, id: &str, op: &Op, trashed: &mut Vec<String>) -> Result<()> {
        match op {
            Op::Mkdir { path } => fs::remove_dir(path).at(path)?,
            Op::Move { from, to } => {
                ensure_free(from)?;
                move_any(to, from)?;
            }
            // Undoing a copy sends the copy to the trash, so even the undo
            // can be taken back by hand.
            Op::Copy { to: path, .. } | Op::Create { path, .. } | Op::Restore { path, .. } => {
                trashed.push(self.trash.put(path)?);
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
                        TransferMode::Copy => trashed.push(self.trash.put(&it.to)?),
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
            Op::Redo { op, .. } => self.undo_op(id, op, trashed)?,
            Op::Undo { .. } | Op::Delete { .. } | Op::Recycle { .. } => {
                return Err(Error::NotUndoable(id.to_owned()))
            }
        }
        Ok(())
    }

    /// Make `op` again after an undo whose trash ids are `trashed`.
    /// Returns what was done this time.
    fn redo_op(&self, id: &str, op: &Op, trashed: &[String]) -> Result<Op> {
        let take = |i: usize| trashed.get(i).cloned().ok_or_else(|| Error::NotUndoable(id.to_owned()));
        Ok(match op {
            Op::Mkdir { path } => {
                fs::create_dir(path).at(path)?;
                op.clone()
            }
            Op::Move { from, to } => {
                ensure_free(to)?;
                move_any(from, to)?;
                op.clone()
            }
            Op::Copy { .. } | Op::Create { .. } => {
                self.trash.restore(&take(0)?)?;
                op.clone()
            }
            Op::Restore { path, .. } => {
                let t = take(0)?;
                self.trash.restore(&t)?;
                Op::Restore { path: path.clone(), trash_id: t }
            }
            Op::Trash { path, .. } => Op::Trash { path: path.clone(), trash_id: self.trash.put(path)? },
            Op::RenameBatch { pairs } => {
                let fwd: Vec<_> = pairs.iter().map(|p| (p.from.clone(), p.to.clone())).collect();
                check_batch(&fwd)?;
                apply_batch(&fwd)?;
                op.clone()
            }
            Op::Transfer { mode, items } => {
                let mut redone = Vec::new();
                let n = items.len();
                for (i, it) in items.iter().enumerate() {
                    let replaced = match &it.replaced_trash_id {
                        Some(_) => Some(self.trash.put(&it.to)?),
                        None => None,
                    };
                    match mode {
                        // The undo trashed the copies last-first.
                        TransferMode::Copy => {
                            self.trash.restore(&take(n - 1 - i)?)?;
                        }
                        TransferMode::Move => {
                            ensure_free(&it.to)?;
                            move_any(&it.from, &it.to)?;
                        }
                    }
                    redone.push(TransferRecord { from: it.from.clone(), to: it.to.clone(), replaced_trash_id: replaced });
                }
                Op::Transfer { mode: *mode, items: redone }
            }
            Op::Redo { op, .. } => self.redo_op(id, op, trashed)?,
            Op::Undo { .. } | Op::Delete { .. } | Op::Recycle { .. } => {
                return Err(Error::NotUndoable(id.to_owned()))
            }
        })
    }

    /// Make again the most recently undone change, as long as nothing new
    /// was done since (like Ctrl+Y in an editor).
    pub fn redo_last(&self, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let entries = self.journal.entries()?;
        let mut redone: Vec<&str> = Vec::new();
        let mut pick = None;
        for e in entries.iter().rev() {
            match &e.op {
                Op::Redo { undo, .. } => redone.push(undo),
                Op::Undo { .. } if redone.contains(&e.id.as_str()) => {}
                Op::Undo { target, trashed } => {
                    pick = Some((e.id.clone(), target.clone(), trashed.clone()));
                    break;
                }
                _ => break,
            }
        }
        let (undo_id, target, trashed) = pick.ok_or_else(|| Error::EntryNotFound("nothing to redo".into()))?;
        let original = entries
            .iter()
            .find(|e| e.id == target)
            .ok_or_else(|| Error::EntryNotFound(target.clone()))?;
        let op = self.redo_op(&target, &original.op, &trashed)?;
        self.journal.record(actor, Op::Redo { undo: undo_id, op: Box::new(op) })
    }

    /// Make again the change that the undo `undo_id` took back, unless
    /// it was already made again. Used by the history screen, where any
    /// undone change can be redone, not only the last one.
    pub fn redo_entry(&self, undo_id: &str, actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let entries = self.journal.entries()?;
        if entries.iter().any(|e| matches!(&e.op, Op::Redo { undo, .. } if undo == undo_id)) {
            return Err(Error::NotUndoable(undo_id.to_owned()));
        }
        let (target, trashed) = entries
            .iter()
            .find_map(|e| match &e.op {
                Op::Undo { target, trashed } if e.id == undo_id => Some((target.clone(), trashed.clone())),
                _ => None,
            })
            .ok_or_else(|| Error::EntryNotFound(undo_id.to_owned()))?;
        let original = entries
            .iter()
            .find(|e| e.id == target)
            .ok_or_else(|| Error::EntryNotFound(target.clone()))?;
        let op = self.redo_op(&target, &original.op, &trashed)?;
        self.journal.record(actor, Op::Redo { undo: undo_id.to_owned(), op: Box::new(op) })
    }

    /// Delete for good. Cannot be undone.
    pub fn delete_permanently(&self, paths: &[PathBuf], actor: Actor) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let mut done = Vec::new();
        for p in paths {
            let p = self.writable_existing(p)?;
            remove_tree(&p)?;
            done.push(display(&p));
        }
        self.journal.record(actor, Op::Delete { paths: done })
    }

    /// Send to the Windows Recycle Bin with `recycle` (the front end owns
    /// the OS call). Restoring is done from the Recycle Bin itself.
    pub fn recycle_with(
        &self,
        paths: &[PathBuf],
        actor: Actor,
        recycle: impl FnOnce(&[PathBuf]) -> std::io::Result<()>,
    ) -> Result<JournalEntry> {
        let _lock = self.lock()?;
        let mut checked = Vec::new();
        for p in paths {
            checked.push(self.writable_existing(p)?);
        }
        let shown: Vec<PathBuf> = checked.iter().map(|p| display(p)).collect();
        recycle(&shown).at(shown.first().cloned().unwrap_or_default())?;
        self.journal.record(actor, Op::Recycle { paths: shown })
    }

    /// What is in Tsukimi's trash, newest first.
    pub fn trash_list(&self) -> Result<Vec<TrashItem>> {
        self.trash.list()
    }

    /// Put trash items back where they were. An item whose delete is still
    /// in the history is restored by undoing that delete, so the history
    /// stays true.
    pub fn trash_restore(&self, ids: &[String], actor: Actor) -> Result<Vec<JournalEntry>> {
        let _lock = self.lock()?;
        let entries = self.journal.entries()?;
        let undone: Vec<&str> = entries
            .iter()
            .filter_map(|e| match &e.op {
                Op::Undo { target, .. } => Some(target.as_str()),
                _ => None,
            })
            .collect();
        let mut out = Vec::new();
        for id in ids {
            let source = entries.iter().rev().find(|e| {
                !undone.contains(&e.id.as_str())
                    && matches!(&e.op, Op::Trash { trash_id, .. } if trash_id == id)
            });
            match source {
                Some(e) => out.push(self.undo_locked(&e.id.clone(), actor.clone())?),
                None => {
                    let path = self.trash.restore(id)?;
                    out.push(self.journal.record(actor.clone(), Op::Restore { path, trash_id: id.clone() })?);
                }
            }
        }
        Ok(out)
    }

    /// Delete trash items for good (all of them with `None`).
    pub fn trash_purge(&self, ids: Option<&[String]>, actor: Actor) -> Result<Option<JournalEntry>> {
        let _lock = self.lock()?;
        let ids: Vec<String> = match ids {
            Some(ids) => ids.to_vec(),
            None => self.trash.list()?.into_iter().map(|t| t.id).collect(),
        };
        if ids.is_empty() {
            return Ok(None);
        }
        let mut paths = Vec::new();
        for id in &ids {
            paths.push(self.trash.purge(id)?);
        }
        Ok(Some(self.journal.record(actor, Op::Delete { paths })?))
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
                Op::Undo { target, .. } => Some(target.as_str()),
                _ => None,
            })
            .collect();
        let last = entries
            .iter()
            .rev()
            .find(|e| {
                !matches!(e.op, Op::Undo { .. } | Op::Delete { .. } | Op::Recycle { .. })
                    && !undone.contains(&e.id.as_str())
                    && pick(e)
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
            self.scope.changeable(path)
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

/// Details of one path, as a folder listing shows them.
pub fn entry_info(path: &Path) -> EntryInfo {
    info(path.to_owned(), fs::symlink_metadata(path).ok())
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
    let ms = |t: std::io::Result<std::time::SystemTime>| {
        t.ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64)
    };
    EntryInfo {
        path: display(&path),
        size: meta.as_ref().filter(|m| m.is_file()).map(|m| m.len()),
        modified_unix_ms: meta.as_ref().and_then(|m| ms(m.modified())),
        created_unix_ms: meta.as_ref().and_then(|m| ms(m.created())),
        hidden: name.starts_with('.') || meta.as_ref().is_some_and(win_hidden),
        cloud: meta.as_ref().and_then(cloud_state),
        name,
        kind,
    }
}

pub(crate) fn decode_text(buf: &[u8], truncated: bool) -> TextPeek {
    let peek = |text: String, encoding| TextPeek { text, truncated, binary: false, encoding };
    if let Some(rest) = buf.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return peek(String::from_utf8_lossy(rest).into_owned(), "UTF-8");
    }
    if buf.starts_with(&[0xFF, 0xFE]) {
        return peek(encoding_rs::UTF_16LE.decode(buf).0.into_owned(), "UTF-16");
    }
    if buf.starts_with(&[0xFE, 0xFF]) {
        return peek(encoding_rs::UTF_16BE.decode(buf).0.into_owned(), "UTF-16");
    }
    if buf[..buf.len().min(8192)].contains(&0) {
        return TextPeek { text: String::new(), truncated, binary: true, encoding: "" };
    }
    match std::str::from_utf8(buf) {
        Ok(s) => peek(s.to_owned(), "UTF-8"),
        // Cut in the middle of a character at the read limit: still UTF-8.
        Err(e) if e.error_len().is_none() && truncated => peek(String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned(), "UTF-8"),
        Err(_) => {
            let (text, _, bad) = encoding_rs::SHIFT_JIS.decode(buf);
            peek(text.into_owned(), if bad { "?" } else { "Shift_JIS" })
        }
    }
}

#[cfg(windows)]
fn win_hidden(m: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN: u32 = 0x2;
    const SYSTEM: u32 = 0x4;
    m.file_attributes() & (HIDDEN | SYSTEM) != 0
}

#[cfg(not(windows))]
fn win_hidden(_: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
pub(crate) fn cloud_state(m: &fs::Metadata) -> Option<&'static str> {
    use std::os::windows::fs::MetadataExt;
    const OFFLINE: u32 = 0x1000;
    const RECALL_ON_OPEN: u32 = 0x40000;
    const PINNED: u32 = 0x80000;
    const UNPINNED: u32 = 0x100000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x400000;
    let a = m.file_attributes();
    if a & PINNED != 0 {
        Some("pinned")
    } else if a & (OFFLINE | RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS | UNPINNED) != 0 {
        Some("online")
    } else {
        None
    }
}

#[cfg(not(windows))]
pub(crate) fn cloud_state(_: &fs::Metadata) -> Option<&'static str> {
    None
}

/// Rename, falling back to copy + delete when the target is on another drive.
pub(crate) fn move_any(from: &Path, to: &Path) -> Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::CrossesDevices => {
            // Same safe copy as the transfers: temporary names, flushed to
            // disk, and the half-made copy taken back when it fails.
            let progress = Progress::default();
            let mut rep = Reporter::new(progress, &|_| {});
            if let Err(e) = copy_tree(from, to, &mut rep, &AtomicBool::new(false), true) {
                if to.symlink_metadata().is_ok() {
                    let _ = remove_tree(to);
                }
                return Err(e);
            }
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
