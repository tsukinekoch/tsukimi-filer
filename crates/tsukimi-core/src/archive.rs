//! Looking inside zip files as if they were folders (read only).
//!
//! A path such as `C:\work\受領.zip\図面\平面図.dwg` names an entry inside
//! the archive `C:\work\受領.zip`. Entries can be listed and copied out
//! (extracted); nothing inside an archive is ever changed.
//!
//! Names: zips made by Windows' own "send to compressed folder" on a
//! Japanese system store names in Shift_JIS without saying so, so a name
//! that is not valid UTF-8 is read as Shift_JIS.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};

use zip::ZipArchive;

use crate::engine::{EntryInfo, EntryKind};
use crate::error::{Error, IoContext, Result};

fn is_zip(p: &Path) -> bool {
    p.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip"))
}

/// Split a path into the zip file it is in and the path inside it
/// (`/`-separated, "" for the archive itself). `None` when no part of the
/// path is a zip file.
pub fn split(path: &Path) -> Option<(PathBuf, String)> {
    let mut zip = path.to_path_buf();
    let mut inner: Vec<String> = Vec::new();
    loop {
        if is_zip(&zip) && zip.is_file() {
            inner.reverse();
            return Some((zip, inner.join("/")));
        }
        let name = zip.file_name()?.to_string_lossy().into_owned();
        inner.push(name);
        if !zip.pop() {
            return None;
        }
    }
}

fn archive_err(path: &Path, e: impl std::fmt::Display) -> Error {
    Error::Archive {
        path: path.to_path_buf(),
        message: e.to_string(),
    }
}

fn open(zip: &Path) -> Result<ZipArchive<File>> {
    let f = File::open(zip).at(zip)?;
    ZipArchive::new(f).map_err(|e| archive_err(zip, e))
}

fn decode_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        Err(_) => encoding_rs::SHIFT_JIS.decode(raw).0.into_owned(),
    }
}

/// The parts of an entry name, or `None` for a name that tries to leave
/// the archive ("..", an absolute path or a drive).
fn parts(name: &str) -> Option<Vec<String>> {
    let norm = name.replace('\\', "/");
    let mut out = Vec::new();
    for c in Path::new(&norm).components() {
        match c {
            Component::Normal(p) => out.push(p.to_string_lossy().into_owned()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

struct Item {
    parts: Vec<String>,
    is_dir: bool,
    size: u64,
    index: usize,
}

fn items(a: &mut ZipArchive<File>) -> Vec<Item> {
    let mut out = Vec::new();
    for i in 0..a.len() {
        let Ok(f) = a.by_index_raw(i) else { continue };
        let name = decode_name(f.name_raw());
        let is_dir = name.ends_with('/') || name.ends_with('\\');
        if let Some(parts) = parts(&name) {
            if !parts.is_empty() {
                out.push(Item {
                    parts,
                    is_dir,
                    size: f.size(),
                    index: i,
                });
            }
        }
    }
    out
}

fn inner_parts(inner: &str) -> Vec<String> {
    inner
        .split('/')
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// The entries directly inside `inner` of the archive, with paths below
/// `virtual_dir` (the path the person opened). Folders that only appear as
/// part of a longer name are listed too.
pub fn list(zip: &Path, inner: &str, virtual_dir: &Path) -> Result<Vec<EntryInfo>> {
    let mut a = open(zip)?;
    let base = inner_parts(inner);
    let mut children: BTreeMap<String, EntryInfo> = BTreeMap::new();
    let mut seen_inner = base.is_empty();
    for it in items(&mut a) {
        if it.parts.len() <= base.len() || it.parts[..base.len()] != base[..] {
            if it.parts == base {
                seen_inner = true;
            }
            continue;
        }
        seen_inner = true;
        let name = it.parts[base.len()].clone();
        let deeper = it.parts.len() > base.len() + 1;
        let is_dir = deeper || it.is_dir;
        let entry = EntryInfo {
            path: virtual_dir.join(&name),
            name: name.clone(),
            kind: if is_dir {
                EntryKind::Dir
            } else {
                EntryKind::File
            },
            size: if is_dir { None } else { Some(it.size) },
            modified_unix_ms: None,
        };
        // A folder entry beats a file entry of the same name (should not happen).
        children
            .entry(name.to_lowercase())
            .and_modify(|e| {
                if is_dir {
                    *e = entry.clone();
                }
            })
            .or_insert(entry);
    }
    if !seen_inner {
        return Err(Error::Io {
            path: virtual_dir.to_path_buf(),
            source: io::Error::new(io::ErrorKind::NotFound, "not in the archive"),
        });
    }
    Ok(children.into_values().collect())
}

/// Copy `inner` (a file or a folder inside the archive, or "" for all of
/// it) out to `to`, which must not exist yet. On failure, what was
/// written is removed again.
pub fn extract(zip: &Path, inner: &str, to: &Path) -> Result<()> {
    let mut a = open(zip)?;
    let base = inner_parts(inner);
    let picked: Vec<Item> = items(&mut a)
        .into_iter()
        .filter(|it| it.parts.len() >= base.len() && it.parts[..base.len()] == base[..])
        .collect();
    if picked.is_empty() {
        return Err(Error::Io {
            path: zip.join(inner),
            source: io::Error::new(io::ErrorKind::NotFound, "not in the archive"),
        });
    }
    let single_file =
        picked.len() == 1 && picked[0].parts == base && !picked[0].is_dir && !base.is_empty();
    let result = (|| -> Result<()> {
        if single_file {
            if let Some(parent) = to.parent() {
                fs::create_dir_all(parent).at(parent)?;
            }
            return write_entry(&mut a, zip, picked[0].index, to);
        }
        fs::create_dir_all(to).at(to)?;
        for it in &picked {
            let rel: PathBuf = it.parts[base.len()..].iter().collect();
            let dest = to.join(rel);
            if it.is_dir {
                fs::create_dir_all(&dest).at(&dest)?;
            } else {
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).at(parent)?;
                }
                write_entry(&mut a, zip, it.index, &dest)?;
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = if to.is_dir() {
            fs::remove_dir_all(to)
        } else {
            fs::remove_file(to)
        };
    }
    result
}

fn write_entry(a: &mut ZipArchive<File>, zip: &Path, index: usize, dest: &Path) -> Result<()> {
    let mut f = a.by_index(index).map_err(|e| archive_err(zip, e))?;
    let mut out = File::create_new(dest).at(dest)?;
    io::copy(&mut f, &mut out).at(dest)?;
    Ok(())
}
