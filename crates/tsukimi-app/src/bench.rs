//! Speed and memory measurements that the person runs from Settings, so
//! Tsukimi can be compared with Explorer on their own PC. Everything works
//! on generated files in a temporary folder; the results hold only
//! numbers, never user names or file names.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

use serde::Serialize;
use tsukimi_core::{Actor, Conflict, Engine, Scope, TransferMode};

/// When the process started (set first thing in `main`).
pub static START: OnceLock<Instant> = OnceLock::new();

/// When each window was asked for, and how long it took to show its list.
#[derive(Default)]
struct Marks {
    opened: HashMap<String, Instant>,
    ready: HashMap<String, u64>,
    /// Exe start to the first window's list, when that window was opened
    /// at start (not later from the tray).
    startup: Option<u64>,
    first_label: Option<String>,
}
static MARKS: OnceLock<Mutex<Marks>> = OnceLock::new();
fn marks() -> std::sync::MutexGuard<'static, Marks> {
    MARKS.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// A window is being created. `at_start` is true for the window opened
/// while Tsukimi starts.
pub fn window_opened(label: &str, at_start: bool) {
    let mut m = marks();
    m.opened.insert(label.to_owned(), Instant::now());
    if at_start && m.first_label.is_none() {
        m.first_label = Some(label.to_owned());
    }
}

/// The window's first list is on screen.
pub fn window_ready(label: &str) {
    let mut m = marks();
    if m.ready.contains_key(label) {
        return;
    }
    if let Some(t) = m.opened.get(label) {
        let ms = t.elapsed().as_millis() as u64;
        m.ready.insert(label.to_owned(), ms);
    }
    if m.first_label.as_deref() == Some(label) && m.startup.is_none() {
        m.startup = START.get().map(|s| s.elapsed().as_millis() as u64);
    }
}

pub fn startup_ms() -> Option<u64> {
    marks().startup
}

pub fn ready_ms(label: &str) -> Option<u64> {
    marks().ready.get(label).copied()
}

#[derive(Serialize)]
pub struct Prepared {
    pub root: PathBuf,
    /// The folder with many files.
    pub big: PathBuf,
    pub big_count: usize,
    /// A nested tree for the search.
    pub tree: PathBuf,
    pub tree_count: usize,
    /// What the copy test copies.
    pub copy_src: PathBuf,
    pub copy_files: usize,
    pub copy_bytes: u64,
}

pub const BIG: usize = 20_000;
const TREE_DIRS: usize = 40;
const TREE_PER_DIR: usize = 500;
const COPY_SMALL: usize = 400;
const COPY_SMALL_BYTES: usize = 64 * 1024;
const COPY_LARGE_BYTES: usize = 128 * 1024 * 1024;

pub fn prepare() -> std::io::Result<Prepared> {
    let root = std::env::temp_dir().join(format!("tsukimi-bench-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let big = root.join("big");
    let tree = root.join("tree");
    let copy_src = root.join("copy-src");
    fs::create_dir_all(&big)?;
    fs::create_dir_all(&copy_src)?;
    let line = b"tsukimi benchmark file\n";
    for i in 0..BIG {
        let ext = ["txt", "jpg", "pdf", "md", "rs"][i % 5];
        fs::write(big.join(format!("file-{i:05}.{ext}")), line)?;
    }
    for d in 0..TREE_DIRS {
        let dir = tree.join(format!("dir-{d:02}")).join("sub");
        fs::create_dir_all(&dir)?;
        for i in 0..TREE_PER_DIR {
            fs::write(dir.join(format!("item-{d:02}-{i:04}.txt")), line)?;
        }
    }
    let small = vec![b'x'; COPY_SMALL_BYTES];
    for i in 0..COPY_SMALL {
        fs::write(copy_src.join(format!("small-{i:04}.bin")), &small)?;
    }
    // A large file of varied bytes, written in pieces.
    {
        use std::io::Write;
        let mut f = std::io::BufWriter::new(fs::File::create(copy_src.join("large.bin"))?);
        let mut chunk = vec![0u8; 1 << 20];
        let mut seed = 0x2545_f491_u32;
        for _ in 0..(COPY_LARGE_BYTES >> 20) {
            for b in chunk.iter_mut() {
                seed ^= seed << 13;
                seed ^= seed >> 17;
                seed ^= seed << 5;
                *b = seed as u8;
            }
            f.write_all(&chunk)?;
        }
        f.flush()?;
    }
    Ok(Prepared {
        root,
        big,
        big_count: BIG,
        tree,
        tree_count: TREE_DIRS * (TREE_PER_DIR + 2),
        copy_src,
        copy_files: COPY_SMALL + 1,
        copy_bytes: (COPY_SMALL * COPY_SMALL_BYTES + COPY_LARGE_BYTES) as u64,
    })
}

/// Only folders that `prepare` made may be removed or copied into.
fn ours(p: &Path) -> bool {
    p.starts_with(std::env::temp_dir())
        && p.components().any(|c| c.as_os_str().to_string_lossy().starts_with("tsukimi-bench-"))
}

pub fn cleanup(root: &Path) -> std::io::Result<()> {
    if ours(root) && root.exists() {
        fs::remove_dir_all(root)?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct CopyTimes {
    /// Tsukimi's copy, in milliseconds (best of the warm runs).
    pub tsukimi_ms: u64,
    /// The Windows shell's copy (what Explorer uses); None elsewhere.
    pub shell_ms: Option<u64>,
}

/// Copy the test files with Tsukimi's engine and with the Windows shell,
/// alternately, so both read from the same warm cache. The engine works on
/// a throwaway data folder, so these copies stay out of the history.
pub fn copy_times(root: &Path, src: &Path) -> Result<CopyTimes, String> {
    if !ours(root) || !ours(src) {
        return Err("not a benchmark folder".into());
    }
    let data = root.join("engine-data");
    let engine = Engine::open(&data, Scope::unrestricted()).map_err(|e| e.to_string())?;
    let sources: Vec<PathBuf> = vec![src.to_path_buf()];
    let cancel = AtomicBool::new(false);
    let mut tsukimi = u64::MAX;
    let mut shell: Option<u64> = None;
    for run in 0..3 {
        let dest = root.join(format!("copy-t{run}"));
        fs::create_dir_all(&dest).map_err(|e| e.to_string())?;
        let t = Instant::now();
        engine
            .transfer(&sources, &dest, TransferMode::Copy, &Conflict::Skip, Actor::Human, &cancel, &|_| {})
            .map_err(|e| e.to_string())?;
        let ms = t.elapsed().as_millis() as u64;
        let _ = fs::remove_dir_all(&dest);
        if run > 0 {
            tsukimi = tsukimi.min(ms);
        }
        if let Some(ms) = shell_copy(src, &root.join(format!("copy-s{run}")))? {
            if run > 0 {
                shell = Some(shell.map_or(ms, |s: u64| s.min(ms)));
            }
        }
        let _ = fs::remove_dir_all(root.join(format!("copy-s{run}")));
    }
    let _ = fs::remove_dir_all(&data);
    Ok(CopyTimes { tsukimi_ms: tsukimi, shell_ms: shell })
}

#[cfg(windows)]
fn shell_copy(src: &Path, dest: &Path) -> Result<Option<u64>, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_NOCONFIRMATION, FOF_NOCONFIRMMKDIR, FOF_NOERRORUI, FOF_SILENT, FO_COPY, SHFILEOPSTRUCTW,
    };
    fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let z = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain([0, 0]).collect() };
    let from = z(src);
    let to = z(dest);
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_COPY,
        pFrom: windows::core::PCWSTR(from.as_ptr()),
        pTo: windows::core::PCWSTR(to.as_ptr()),
        fFlags: (FOF_NOCONFIRMATION | FOF_NOCONFIRMMKDIR | FOF_NOERRORUI | FOF_SILENT).0 as u16,
        ..Default::default()
    };
    let t = Instant::now();
    let r = unsafe { SHFileOperationW(&mut op) };
    let ms = t.elapsed().as_millis() as u64;
    if r != 0 {
        return Err(format!("Windows のコピーが失敗した ({r})"));
    }
    Ok(Some(ms))
}

#[cfg(not(windows))]
fn shell_copy(_src: &Path, _dest: &Path) -> Result<Option<u64>, String> {
    Ok(None)
}

#[derive(Serialize, Default)]
pub struct Memory {
    /// Tsukimi's own process, MB.
    pub app_mb: f64,
    /// Its WebView2 (or WebKit) child processes, MB.
    pub view_mb: f64,
    pub view_processes: usize,
    /// All explorer.exe processes (they include the taskbar), MB.
    pub explorer_mb: Option<f64>,
}

const MB: f64 = 1024.0 * 1024.0;

/// Private memory (what Task Manager's Memory column shows) of Tsukimi,
/// of the processes it started, and of Explorer.
#[cfg(windows)]
pub fn memory() -> Memory {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX};
    use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let private = |pid: u32| -> u64 {
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return 0 };
            let mut c = PROCESS_MEMORY_COUNTERS_EX { cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32, ..Default::default() };
            let ok = GetProcessMemoryInfo(h, &mut c as *mut _ as *mut PROCESS_MEMORY_COUNTERS, c.cb).is_ok();
            let _ = CloseHandle(h);
            if ok { c.PrivateUsage as u64 } else { 0 }
        }
    };
    let mut procs: Vec<(u32, u32, String)> = Vec::new();
    unsafe {
        if let Ok(snap) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) {
            let mut e = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
            if Process32FirstW(snap, &mut e).is_ok() {
                loop {
                    let n = e.szExeFile.iter().position(|&c| c == 0).unwrap_or(e.szExeFile.len());
                    procs.push((e.th32ProcessID, e.th32ParentProcessID, String::from_utf16_lossy(&e.szExeFile[..n]).to_lowercase()));
                    if Process32NextW(snap, &mut e).is_err() {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snap);
        }
    }
    let me = std::process::id();
    let kids = descendants(me, &procs);
    let explorer: u64 = procs.iter().filter(|p| p.2 == "explorer.exe").map(|p| private(p.0)).sum();
    Memory {
        app_mb: private(me) as f64 / MB,
        view_mb: kids.iter().map(|&p| private(p)).sum::<u64>() as f64 / MB,
        view_processes: kids.len(),
        explorer_mb: Some(explorer as f64 / MB),
    }
}

/// Resident memory from /proc (for checks on Linux).
#[cfg(not(windows))]
pub fn memory() -> Memory {
    let mut procs = Vec::new();
    for e in fs::read_dir("/proc").into_iter().flatten().flatten() {
        let Ok(pid) = e.file_name().to_string_lossy().parse::<u32>() else { continue };
        let Ok(stat) = fs::read_to_string(e.path().join("stat")) else { continue };
        let Some(rest) = stat.rsplit_once(')').map(|x| x.1) else { continue };
        let ppid = rest.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        procs.push((pid, ppid, String::new()));
    }
    let rss = |pid: u32| -> u64 {
        fs::read_to_string(format!("/proc/{pid}/status"))
            .ok()
            .and_then(|s| s.lines().find(|l| l.starts_with("VmRSS:")).and_then(|l| l.split_whitespace().nth(1)?.parse::<u64>().ok()))
            .unwrap_or(0)
            * 1024
    };
    let me = std::process::id();
    let kids = descendants(me, &procs);
    Memory {
        app_mb: rss(me) as f64 / MB,
        view_mb: kids.iter().map(|&p| rss(p)).sum::<u64>() as f64 / MB,
        view_processes: kids.len(),
        explorer_mb: None,
    }
}

fn descendants(root: u32, procs: &[(u32, u32, String)]) -> Vec<u32> {
    let mut out = Vec::new();
    let mut todo = vec![root];
    while let Some(p) = todo.pop() {
        let kids: Vec<u32> = procs.iter().filter(|x| x.1 == p && x.0 != root && !out.contains(&x.0)).map(|x| x.0).collect();
        out.extend(&kids);
        todo.extend(kids);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn descendants_follow_the_tree() {
        let p = vec![(1, 0, String::new()), (2, 1, String::new()), (3, 2, String::new()), (4, 9, String::new())];
        let mut d = descendants(1, &p);
        d.sort();
        assert_eq!(d, vec![2, 3]);
    }

    #[test]
    fn only_benchmark_folders_are_ours() {
        assert!(!ours(Path::new("/home")));
        assert!(ours(&std::env::temp_dir().join("tsukimi-bench-1").join("big")));
        assert!(!ours(&std::env::temp_dir().join("other")));
    }
}
