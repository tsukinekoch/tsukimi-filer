use std::fs;
use std::ops::Add;
use std::path::Path;

use rayon::prelude::*;
use serde::Serialize;

/// Total size of a folder. Symlinks and junctions are counted as entries but
/// not followed, so a link loop cannot hang the scan or double count.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct DirSize {
    pub bytes: u64,
    pub files: u64,
    pub dirs: u64,
    /// Entries that could not be read (permission denied and similar).
    pub errors: u64,
}

impl Add for DirSize {
    type Output = Self;
    fn add(self, o: Self) -> Self {
        Self {
            bytes: self.bytes + o.bytes,
            files: self.files + o.files,
            dirs: self.dirs + o.dirs,
            errors: self.errors + o.errors,
        }
    }
}

pub fn dir_size(path: &Path) -> DirSize {
    match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => walk(path),
        Ok(m) => DirSize {
            bytes: m.len(),
            files: 1,
            ..Default::default()
        },
        Err(_) => DirSize {
            errors: 1,
            ..Default::default()
        },
    }
}

fn walk(dir: &Path) -> DirSize {
    let entries: Vec<_> = match fs::read_dir(dir) {
        Ok(rd) => rd.collect(),
        Err(_) => {
            return DirSize {
                errors: 1,
                ..Default::default()
            }
        }
    };
    let own = DirSize {
        dirs: 1,
        ..Default::default()
    };
    entries
        .into_par_iter()
        .map(|entry| {
            let Ok(entry) = entry else {
                return DirSize {
                    errors: 1,
                    ..Default::default()
                };
            };
            match entry.metadata() {
                Ok(m) if m.is_dir() && !m.is_symlink() => walk(&entry.path()),
                Ok(m) => DirSize {
                    bytes: m.len(),
                    files: 1,
                    ..Default::default()
                },
                Err(_) => DirSize {
                    errors: 1,
                    ..Default::default()
                },
            }
        })
        .reduce(DirSize::default, Add::add)
        + own
}
