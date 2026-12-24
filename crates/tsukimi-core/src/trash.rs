use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::engine::move_any;
use crate::error::{Error, IoContext, Result};
use crate::journal::new_id;

#[derive(Serialize, Deserialize)]
struct Origin {
    original: PathBuf,
    #[serde(default)]
    at_unix_ms: u64,
}

/// One thing in Tsukimi's trash, for the trash screen.
#[derive(Debug, Clone, Serialize)]
pub struct TrashItem {
    pub id: String,
    /// Where it was, and where restoring puts it back.
    pub original: PathBuf,
    pub name: String,
    pub is_dir: bool,
    /// File length; folders are measured by the UI on demand.
    pub size: Option<u64>,
    pub trashed_unix_ms: u64,
}

/// Tsukimi's own trash. Unlike the Windows Recycle Bin it is always on,
/// has no size cap that silently deletes, and every item maps to a journal
/// entry, so an agent's delete can always be undone.
pub(crate) struct Trash {
    root: PathBuf,
}

impl Trash {
    pub fn open(root: PathBuf) -> Result<Self> {
        fs::create_dir_all(&root).at(&root)?;
        Ok(Self { root })
    }

    pub fn put(&self, path: &Path) -> Result<String> {
        let id = new_id();
        let slot = self.root.join(&id);
        fs::create_dir(&slot).at(&slot)?;
        let origin = serde_json::to_vec(&Origin {
            original: path.to_owned(),
            at_unix_ms: crate::journal::now_ms(),
        })
        .map_err(|e| Error::Journal(e.to_string()))?;
        let origin_path = slot.join("origin.json");
        fs::write(&origin_path, origin).at(&origin_path)?;
        move_any(path, &slot.join("item"))?;
        Ok(id)
    }

    fn origin(&self, id: &str) -> Result<Origin> {
        let origin_path = self.root.join(id).join("origin.json");
        let bytes = fs::read(&origin_path).at(&origin_path)?;
        serde_json::from_slice(&bytes).map_err(|e| Error::Journal(e.to_string()))
    }

    /// Everything in the trash, newest first.
    pub fn list(&self) -> Result<Vec<TrashItem>> {
        let mut out = Vec::new();
        for slot in fs::read_dir(&self.root).at(&self.root)?.flatten() {
            let id = slot.file_name().to_string_lossy().into_owned();
            let Ok(origin) = self.origin(&id) else { continue };
            let Ok(meta) = fs::symlink_metadata(slot.path().join("item")) else { continue };
            let at = match origin.at_unix_ms {
                0 => slot
                    .metadata()
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
                n => n,
            };
            out.push(TrashItem {
                name: origin
                    .original
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                original: dunce::simplified(&origin.original).to_owned(),
                is_dir: meta.is_dir(),
                size: meta.is_file().then(|| meta.len()),
                trashed_unix_ms: at,
                id,
            });
        }
        out.sort_by(|a, b| b.trashed_unix_ms.cmp(&a.trashed_unix_ms));
        Ok(out)
    }

    /// Delete an item for good.
    pub fn purge(&self, id: &str) -> Result<PathBuf> {
        let original = self.origin(id)?.original;
        let slot = self.root.join(id);
        crate::transfer::remove_tree(&slot)?;
        Ok(original)
    }

    pub fn restore(&self, id: &str) -> Result<PathBuf> {
        let slot = self.root.join(id);
        let origin = self.origin(id)?;
        if origin.original.symlink_metadata().is_ok() {
            return Err(Error::AlreadyExists(origin.original));
        }
        move_any(&slot.join("item"), &origin.original)?;
        fs::remove_dir_all(&slot).at(&slot)?;
        Ok(origin.original)
    }
}
