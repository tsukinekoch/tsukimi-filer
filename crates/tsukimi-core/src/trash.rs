use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::engine::move_any;
use crate::error::{Error, IoContext, Result};
use crate::journal::new_id;

#[derive(Serialize, Deserialize)]
struct Origin {
    original: PathBuf,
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
        })
        .map_err(|e| Error::Journal(e.to_string()))?;
        let origin_path = slot.join("origin.json");
        fs::write(&origin_path, origin).at(&origin_path)?;
        move_any(path, &slot.join("item"))?;
        Ok(id)
    }

    pub fn restore(&self, id: &str) -> Result<PathBuf> {
        let slot = self.root.join(id);
        let origin_path = slot.join("origin.json");
        let bytes = fs::read(&origin_path).at(&origin_path)?;
        let origin: Origin =
            serde_json::from_slice(&bytes).map_err(|e| Error::Journal(e.to_string()))?;
        if origin.original.symlink_metadata().is_ok() {
            return Err(Error::AlreadyExists(origin.original));
        }
        move_any(&slot.join("item"), &origin.original)?;
        fs::remove_dir_all(&slot).at(&slot)?;
        Ok(origin.original)
    }
}
