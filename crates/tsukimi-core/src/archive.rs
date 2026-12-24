//! Zip compress and extract, with progress and cancel.

use std::fs::{self, File};
use std::io::{BufWriter, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::{Error, IoContext, Result};
use crate::transfer::{measure, Reporter};

const CHUNK: usize = 1 << 20;

fn zip_err(path: &Path, e: zip::result::ZipError) -> Error {
    match e {
        zip::result::ZipError::Io(source) => Error::Io { path: path.to_owned(), source },
        other => Error::Io {
            path: path.to_owned(),
            source: std::io::Error::new(std::io::ErrorKind::InvalidData, other.to_string()),
        },
    }
}

/// Copy `r` into `w` in chunks, counting bytes and honouring `cancel`.
fn pump(r: &mut dyn Read, w: &mut dyn Write, at: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<()> {
    let mut buf = vec![0u8; CHUNK];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(Error::Cancelled);
        }
        let n = r.read(&mut buf).at(at)?;
        if n == 0 {
            return Ok(());
        }
        w.write_all(&buf[..n]).at(at)?;
        rep.progress.done_bytes += n as u64;
        rep.tick(false);
    }
}

/// Write `sources` (files or folders, all in one folder) into a new zip at
/// `out`. Entry names are relative to the sources' folder.
pub(crate) fn compress(sources: &[PathBuf], out: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<()> {
    let (total_bytes, total_files) = measure(sources, cancel);
    rep.progress.total_bytes = total_bytes;
    rep.progress.total_files = total_files;
    rep.tick(true);

    let file = File::create_new(out).at(out)?;
    let mut zip = ZipWriter::new(BufWriter::new(file));
    let opts = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .large_file(false);

    fn add(
        zip: &mut ZipWriter<BufWriter<File>>,
        path: &Path,
        name: &str,
        opts: SimpleFileOptions,
        out: &Path,
        rep: &mut Reporter,
        cancel: &AtomicBool,
    ) -> Result<()> {
        let meta = fs::symlink_metadata(path).at(path)?;
        if meta.is_dir() {
            zip.add_directory(format!("{name}/"), opts).map_err(|e| zip_err(out, e))?;
            let mut children: Vec<_> = fs::read_dir(path).at(path)?.flatten().map(|e| e.path()).collect();
            children.sort();
            for c in children {
                let child = format!("{name}/{}", c.file_name().unwrap_or_default().to_string_lossy());
                add(zip, &c, &child, opts, out, rep, cancel)?;
            }
        } else if meta.is_file() {
            rep.progress.current = Some(path.to_owned());
            let opts = opts.large_file(meta.len() >= 0xFFFF_FFFF);
            zip.start_file(name, opts).map_err(|e| zip_err(out, e))?;
            let mut f = File::open(path).at(path)?;
            pump(&mut f, zip, path, rep, cancel)?;
            rep.progress.done_files += 1;
        }
        Ok(())
    }

    let result = (|| {
        for src in sources {
            let name = src.file_name().unwrap_or_default().to_string_lossy().into_owned();
            add(&mut zip, src, &name, opts, out, rep, cancel)?;
        }
        let mut w = zip.finish().map_err(|e| zip_err(out, e))?;
        w.flush().at(out)
    })();
    if result.is_err() {
        let _ = fs::remove_file(out);
    }
    result
}

/// A zip entry's name as the person meant it. Zips made by Japanese
/// Windows often store Shift_JIS names without the UTF-8 flag.
fn entry_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_owned(),
        Err(_) => encoding_rs::SHIFT_JIS.decode(raw).0.into_owned(),
    }
}

/// The relative path an entry may be written to, or None for names that
/// would escape the target folder ("../", absolute paths, drive letters).
fn safe_relative(name: &str) -> Option<PathBuf> {
    let name = name.replace('\\', "/");
    let mut out = PathBuf::new();
    for comp in Path::new(&name).components() {
        match comp {
            Component::Normal(c) => {
                let s = c.to_string_lossy();
                if s.contains(':') {
                    return None;
                }
                out.push(c);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

/// Extract `archive` into the folder `dest`, which must not exist yet.
/// Entries that would land outside `dest` are skipped and returned.
pub(crate) fn extract(archive: &Path, dest: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<Vec<String>> {
    let file = File::open(archive).at(archive)?;
    let mut zip = ZipArchive::new(file).map_err(|e| zip_err(archive, e))?;
    let mut total = 0u64;
    for i in 0..zip.len() {
        if let Ok(e) = zip.by_index_raw(i) {
            total += e.size();
        }
    }
    rep.progress.total_bytes = total;
    rep.progress.total_files = zip.len() as u64;
    rep.tick(true);

    fs::create_dir(dest).at(dest)?;
    let mut skipped = Vec::new();
    let result = (|| {
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(|e| zip_err(archive, e))?;
            let name = entry_name(entry.name_raw());
            let Some(rel) = safe_relative(&name) else {
                skipped.push(name);
                continue;
            };
            let target = dest.join(&rel);
            if entry.is_dir() {
                fs::create_dir_all(&target).at(&target)?;
            } else {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).at(parent)?;
                }
                rep.progress.current = Some(target.clone());
                let mut out = BufWriter::new(File::create(&target).at(&target)?);
                pump(&mut entry, &mut out, &target, rep, cancel)?;
                out.flush().at(&target)?;
            }
            rep.progress.done_files += 1;
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_dir_all(dest);
        return Err(e);
    }
    Ok(skipped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_escaping_names() {
        assert_eq!(safe_relative("a/b.txt"), Some(PathBuf::from("a").join("b.txt")));
        assert_eq!(safe_relative("./a"), Some(PathBuf::from("a")));
        assert_eq!(safe_relative("../evil"), None);
        assert_eq!(safe_relative("a/../../evil"), None);
        assert_eq!(safe_relative("/etc/passwd"), None);
        assert_eq!(safe_relative("C:/x"), None);
        assert_eq!(safe_relative("..\\evil"), None);
    }

    #[test]
    fn decodes_shift_jis_names() {
        let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("資料/写真.jpg");
        assert_eq!(entry_name(&sjis), "資料/写真.jpg");
        assert_eq!(entry_name("普通.txt".as_bytes()), "普通.txt");
    }
}
