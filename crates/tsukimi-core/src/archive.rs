//! Archives: zip and 7z compress; zip, 7z, tar (.tar, .tar.gz, .tgz)
//! extract, and on Windows anything else its tar.exe reads (rar…).
//! All with progress and cancel, and no entry may land outside the target.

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
    if lower_name(out).ends_with(".7z") {
        return compress_7z(sources, out, rep, cancel);
    }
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
    let result = match Kind::of(archive) {
        Kind::Zip => extract_zip(archive, dest, rep, cancel),
        Kind::SevenZ => extract_7z(archive, dest, rep, cancel),
        Kind::Tar { gz } => extract_tar(archive, dest, gz, rep, cancel),
        Kind::Other => extract_with_system_tar(archive, dest, cancel),
    };
    if result.is_err() {
        let _ = fs::remove_dir_all(dest);
    }
    result
}

#[derive(Debug, PartialEq)]
pub(crate) enum Kind {
    Zip,
    SevenZ,
    Tar { gz: bool },
    Other,
}

impl Kind {
    pub(crate) fn of(path: &Path) -> Kind {
        let n = lower_name(path);
        if n.ends_with(".zip") {
            Kind::Zip
        } else if n.ends_with(".7z") {
            Kind::SevenZ
        } else if n.ends_with(".tar") {
            Kind::Tar { gz: false }
        } else if n.ends_with(".tar.gz") || n.ends_with(".tgz") {
            Kind::Tar { gz: true }
        } else {
            Kind::Other
        }
    }
}

/// The name of an extracted folder: "a.tar.gz" -> "a".
pub(crate) fn archive_stem(file: &str) -> &str {
    let l = file.to_lowercase();
    for ext in [".tar.gz", ".tgz", ".tar", ".zip", ".7z", ".rar"] {
        if l.ends_with(ext) && l.len() > ext.len() {
            return &file[..file.len() - ext.len()];
        }
    }
    crate::transfer::split_name(file, false).0
}

fn lower_name(p: &Path) -> String {
    p.file_name().unwrap_or_default().to_string_lossy().to_lowercase()
}

fn invalid(at: &Path, msg: impl ToString) -> Error {
    Error::Io { path: at.to_owned(), source: std::io::Error::new(std::io::ErrorKind::InvalidData, msg.to_string()) }
}

/// Reads a file while counting progress; fails once cancelled.
struct Counted<'a, 'b> {
    inner: File,
    rep: &'a mut Reporter<'b>,
    cancel: &'a AtomicBool,
}

impl Read for Counted<'_, '_> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "cancelled"));
        }
        let n = self.inner.read(buf)?;
        self.rep.progress.done_bytes += n as u64;
        self.rep.tick(false);
        Ok(n)
    }
}

fn compress_7z(sources: &[PathBuf], out: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<()> {
    use sevenz_rust2::{ArchiveEntry, ArchiveWriter};
    let (total_bytes, total_files) = measure(sources, cancel);
    rep.progress.total_bytes = total_bytes;
    rep.progress.total_files = total_files;
    rep.tick(true);
    File::create_new(out).at(out)?;
    let result = (|| {
        let mut w = ArchiveWriter::create(out).map_err(|e| invalid(out, e))?;
        let mut stack: Vec<(PathBuf, String)> =
            sources.iter().rev().map(|s| (s.clone(), s.file_name().unwrap_or_default().to_string_lossy().into_owned())).collect();
        while let Some((path, name)) = stack.pop() {
            if cancel.load(Ordering::Relaxed) {
                return Err(Error::Cancelled);
            }
            let meta = fs::symlink_metadata(&path).at(&path)?;
            if meta.is_dir() {
                w.push_archive_entry::<File>(ArchiveEntry::new_directory(&name), None).map_err(|e| invalid(out, e))?;
                let mut children: Vec<_> = fs::read_dir(&path).at(&path)?.flatten().map(|e| e.path()).collect();
                children.sort();
                for c in children.into_iter().rev() {
                    let child = format!("{name}/{}", c.file_name().unwrap_or_default().to_string_lossy());
                    stack.push((c, child));
                }
            } else if meta.is_file() {
                rep.progress.current = Some(path.clone());
                let reader = Counted { inner: File::open(&path).at(&path)?, rep, cancel };
                let r = w.push_archive_entry(ArchiveEntry::from_path(&path, name), Some(reader));
                if cancel.load(Ordering::Relaxed) {
                    return Err(Error::Cancelled);
                }
                r.map_err(|e| invalid(&path, e))?;
                rep.progress.done_files += 1;
            }
        }
        w.finish().at(out)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(out);
    }
    result
}

fn extract_7z(archive: &Path, dest: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<Vec<String>> {
    let reader = sevenz_rust2::ArchiveReader::open(archive, sevenz_rust2::Password::empty());
    let total: u64 = match &reader {
        Ok(r) => r.archive().files.iter().map(|f| f.size()).sum(),
        Err(_) => 0,
    };
    drop(reader);
    rep.progress.total_bytes = total;
    rep.tick(true);
    fs::create_dir(dest).at(dest)?;
    let mut skipped = Vec::new();
    let mut failure: Option<Error> = None;
    let r = sevenz_rust2::decompress_file_with_extract_fn(archive, dest, |entry, data, _| {
        if cancel.load(Ordering::Relaxed) {
            failure = Some(Error::Cancelled);
            return Ok(false);
        }
        let Some(rel) = safe_relative(entry.name()) else {
            skipped.push(entry.name().to_owned());
            return Ok(true);
        };
        let target = dest.join(rel);
        let step = (|| -> Result<()> {
            if entry.is_directory() {
                fs::create_dir_all(&target).at(&target)
            } else {
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).at(parent)?;
                }
                rep.progress.current = Some(target.clone());
                let mut out = BufWriter::new(File::create(&target).at(&target)?);
                pump(data, &mut out, &target, rep, cancel)?;
                out.flush().at(&target)?;
                rep.progress.done_files += 1;
                Ok(())
            }
        })();
        match step {
            Ok(()) => Ok(true),
            Err(e) => {
                failure = Some(e);
                Ok(false)
            }
        }
    });
    if let Some(e) = failure {
        return Err(e);
    }
    r.map_err(|e| invalid(archive, e))?;
    Ok(skipped)
}

fn extract_tar(archive: &Path, dest: &Path, gz: bool, rep: &mut Reporter, cancel: &AtomicBool) -> Result<Vec<String>> {
    let file = File::open(archive).at(archive)?;
    rep.progress.total_bytes = file.metadata().map(|m| m.len()).unwrap_or(0);
    rep.tick(true);
    let reader: Box<dyn Read> = if gz { Box::new(flate2::read::GzDecoder::new(file)) } else { Box::new(file) };
    let mut tar = tar::Archive::new(reader);
    fs::create_dir(dest).at(dest)?;
    let mut skipped = Vec::new();
    for entry in tar.entries().at(archive)? {
        let mut entry = entry.at(archive)?;
        let name = entry_name(&entry.path_bytes());
        let kind = entry.header().entry_type();
        // Links could point outside the folder: not extracted.
        let Some(rel) = safe_relative(&name).filter(|_| kind.is_file() || kind.is_dir()) else {
            skipped.push(name);
            continue;
        };
        let target = dest.join(rel);
        if kind.is_dir() {
            fs::create_dir_all(&target).at(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).at(parent)?;
        }
        rep.progress.current = Some(target.clone());
        let mut out = BufWriter::new(File::create(&target).at(&target)?);
        pump(&mut entry, &mut out, &target, rep, cancel)?;
        out.flush().at(&target)?;
        rep.progress.done_files += 1;
    }
    Ok(skipped)
}

/// rar and other formats: Windows' own tar.exe (libarchive) reads them.
/// It refuses paths that leave the folder by itself.
#[cfg(windows)]
fn extract_with_system_tar(archive: &Path, dest: &Path, cancel: &AtomicBool) -> Result<Vec<String>> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let tar = std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join(r"System32\tar.exe")).unwrap_or_else(|| "tar.exe".into());
    fs::create_dir(dest).at(dest)?;
    let mut child = std::process::Command::new(tar)
        .arg("-xf")
        .arg(archive)
        .arg("-C")
        .arg(dest)
        .stderr(std::process::Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .at(archive)?;
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Error::Cancelled);
        }
        if let Some(status) = child.try_wait().at(archive)? {
            if status.success() {
                return Ok(Vec::new());
            }
            let mut msg = String::new();
            if let Some(mut e) = child.stderr.take() {
                let _ = e.read_to_string(&mut msg);
            }
            return Err(invalid(archive, format!("展開できなかった: {}", msg.trim())));
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(not(windows))]
fn extract_with_system_tar(archive: &Path, _dest: &Path, _cancel: &AtomicBool) -> Result<Vec<String>> {
    Err(invalid(archive, "この形式は展開できない"))
}

fn extract_zip(archive: &Path, dest: &Path, rep: &mut Reporter, cancel: &AtomicBool) -> Result<Vec<String>> {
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
