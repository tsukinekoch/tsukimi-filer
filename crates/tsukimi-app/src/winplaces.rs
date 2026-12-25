//! Places that only Windows has: drives with their kind and free space,
//! network shares and servers, mapped drives, and the recent files list.
//!
//! Elsewhere the functions return empty results, so the UI can call them
//! on any OS.

use std::path::PathBuf;

use serde::Serialize;

#[derive(Serialize, Clone)]
pub struct Drive {
    /// "C:\"
    pub path: PathBuf,
    /// "Windows (C:)", "\\nas\share (Z:)"
    pub name: String,
    /// "fixed", "removable", "network", "cdrom", "other"
    pub drive_type: &'static str,
}

#[derive(Serialize)]
pub struct Space {
    pub free: u64,
    pub total: u64,
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{ERROR_NO_MORE_ITEMS, HANDLE, HWND, NO_ERROR};
    use windows::Win32::NetworkManagement::WNet::{
        WNetCancelConnection2W, WNetCloseEnum, WNetConnectionDialog, WNetEnumResourceW, WNetGetConnectionW, WNetOpenEnumW,
        CONNECT_UPDATE_PROFILE, NETRESOURCEW, RESOURCETYPE_DISK, RESOURCEUSAGE_ALL, RESOURCE_CONTEXT,
    };
    use windows::Win32::NetworkManagement::NetManagement::NetApiBufferFree;
    use windows::Win32::Storage::FileSystem::{
        GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives, GetVolumeInformationW, NetShareEnum, SHARE_INFO_1,
        STYPE_DISKTREE,
    };

    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }
    fn from_wide(p: PWSTR) -> String {
        if p.is_null() {
            return String::new();
        }
        unsafe { p.to_string().unwrap_or_default() }
    }

    pub fn drives() -> Vec<Drive> {
        let mask = unsafe { GetLogicalDrives() };
        (0..26u8)
            .filter(|i| mask & (1 << i) != 0)
            .map(|i| {
                let root = format!("{}:\\", (b'A' + i) as char);
                let w = wide(&root);
                // GetDriveTypeW never touches the device, so it is safe for a
                // disconnected network drive or an empty card reader.
                let t = unsafe { GetDriveTypeW(PCWSTR(w.as_ptr())) };
                let drive_type = match t {
                    2 => "removable",
                    3 => "fixed",
                    4 => "network",
                    5 => "cdrom",
                    _ => "other",
                };
                let letter = &root[..2];
                let label = match drive_type {
                    "network" => remote_name(letter),
                    // Asking a removable or optical drive for its label can
                    // spin it up or wait for media; only fixed ones are asked.
                    "fixed" => volume_label(&w),
                    _ => None,
                };
                let fallback = match drive_type {
                    "removable" => "USB ドライブ",
                    "cdrom" => "DVD ドライブ",
                    "network" => "ネットワーク",
                    _ => "ローカル ディスク",
                };
                let name = format!("{} ({letter})", label.filter(|l| !l.is_empty()).unwrap_or_else(|| fallback.into()));
                Drive { path: root.into(), name, drive_type }
            })
            .collect()
    }

    fn volume_label(root: &[u16]) -> Option<String> {
        let mut buf = [0u16; 261];
        unsafe { GetVolumeInformationW(PCWSTR(root.as_ptr()), Some(&mut buf), None, None, None, None) }.ok()?;
        let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Some(String::from_utf16_lossy(&buf[..n]))
    }

    fn remote_name(letter: &str) -> Option<String> {
        let w = wide(letter);
        let mut buf = vec![0u16; 1024];
        let mut len = buf.len() as u32;
        let r = unsafe { WNetGetConnectionW(PCWSTR(w.as_ptr()), Some(PWSTR(buf.as_mut_ptr())), &mut len) };
        (r == NO_ERROR).then(|| {
            let n = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            String::from_utf16_lossy(&buf[..n])
        })
    }

    pub fn space(path: &Path) -> Option<Space> {
        let w = wide(&path.to_string_lossy());
        let (mut free, mut total) = (0u64, 0u64);
        unsafe { GetDiskFreeSpaceExW(PCWSTR(w.as_ptr()), Some(&mut free), Some(&mut total), None) }.ok()?;
        Some(Space { free, total })
    }

    /// Shares of `\\server`, as `\\server\share`.
    pub fn shares(server: &str) -> std::io::Result<Vec<String>> {
        let w = wide(server);
        let mut buf: *mut u8 = std::ptr::null_mut();
        let (mut read, mut total) = (0u32, 0u32);
        let r = unsafe { NetShareEnum(PCWSTR(w.as_ptr()), 1, &mut buf, u32::MAX, &mut read, &mut total, None) };
        if r != 0 {
            return Err(std::io::Error::from_raw_os_error(r as i32));
        }
        let mut out = Vec::new();
        if !buf.is_null() {
            let items = unsafe { std::slice::from_raw_parts(buf as *const SHARE_INFO_1, read as usize) };
            for s in items {
                // Disk shares only; admin shares (C$, IPC$) end with $.
                if s.shi1_type.0 & 0xff == STYPE_DISKTREE.0 {
                    let name = from_wide(s.shi1_netname);
                    if !name.ends_with('$') {
                        out.push(format!("{}\\{name}", server.trim_end_matches('\\')));
                    }
                }
            }
            unsafe { NetApiBufferFree(Some(buf as *const _)) };
        }
        out.sort_by_key(|s| s.to_lowercase());
        Ok(out)
    }

    /// Computers nearby (the "network neighborhood"), as `\\name`.
    pub fn servers() -> Vec<String> {
        let mut h = HANDLE::default();
        if unsafe { WNetOpenEnumW(RESOURCE_CONTEXT, RESOURCETYPE_DISK, RESOURCEUSAGE_ALL, None, &mut h) } != NO_ERROR {
            return Vec::new();
        }
        let mut out = Vec::new();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let mut count = u32::MAX;
            let mut size = buf.len() as u32;
            let r = unsafe { WNetEnumResourceW(h, &mut count, buf.as_mut_ptr().cast(), &mut size) };
            if r == ERROR_NO_MORE_ITEMS || r != NO_ERROR {
                break;
            }
            let items = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const NETRESOURCEW, count as usize) };
            for n in items {
                let name = from_wide(n.lpRemoteName);
                // Servers look like \\NAME (no further backslash).
                if name.starts_with("\\\\") && !name[2..].contains('\\') {
                    out.push(name);
                }
            }
        }
        unsafe {
            let _ = WNetCloseEnum(h);
        }
        out.sort_by_key(|s| s.to_lowercase());
        out.dedup();
        out
    }

    /// Windows' own "Map network drive" dialog. Returns whether a drive was added.
    pub fn map_drive(hwnd: isize) -> bool {
        unsafe { WNetConnectionDialog(HWND(hwnd as *mut _), RESOURCETYPE_DISK.0) == NO_ERROR }
    }

    pub fn disconnect(letter: &str) -> std::io::Result<()> {
        let w = wide(letter.trim_end_matches('\\'));
        let r = unsafe { WNetCancelConnection2W(PCWSTR(w.as_ptr()), CONNECT_UPDATE_PROFILE, false) };
        if r == NO_ERROR {
            Ok(())
        } else {
            Err(std::io::Error::from_raw_os_error(r.0 as i32))
        }
    }

    /// Targets of the newest shortcuts in the Recent folder, newest first.
    pub fn recent(limit: usize) -> Vec<PathBuf> {
        let Some(dir) = std::env::var_os("APPDATA").map(|a| PathBuf::from(a).join(r"Microsoft\Windows\Recent")) else {
            return Vec::new();
        };
        let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
        let mut links: Vec<(std::time::SystemTime, PathBuf)> = rd
            .flatten()
            .filter(|e| e.path().extension().is_some_and(|x| x.eq_ignore_ascii_case("lnk")))
            .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
            .collect();
        links.sort_by_key(|b| std::cmp::Reverse(b.0));
        links.truncate(limit * 2);
        let mut out = Vec::new();
        for t in link_targets(links.into_iter().map(|l| l.1).collect()).into_iter().flatten() {
            if !out.contains(&t) {
                out.push(t);
            }
            if out.len() >= limit {
                break;
            }
        }
        out
    }

    /// Where each .lnk points and whether that was a folder, read from the
    /// shortcut itself: the target is not touched, so a sleeping network
    /// drive cannot hold the caller.
    pub fn link_details(links: Vec<PathBuf>) -> Vec<Option<(PathBuf, bool)>> {
        use windows::core::Interface;
        use windows::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_DIRECTORY, WIN32_FIND_DATAW};
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
        };
        use windows::Win32::UI::Shell::{IShellLinkW, ShellLink, SLGP_RAWPATH};
        let n = links.len();
        std::thread::spawn(move || unsafe {
            let mut out = vec![None; links.len()];
            if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
                return out;
            }
            if let Ok(link) = CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER) {
                if let Ok(file) = link.cast::<IPersistFile>() {
                    for (i, p) in links.iter().enumerate() {
                        let w: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
                        if file.Load(PCWSTR(w.as_ptr()), STGM_READ).is_err() {
                            continue;
                        }
                        let mut buf = [0u16; 1024];
                        let mut fd = WIN32_FIND_DATAW::default();
                        if link.GetPath(&mut buf, &mut fd, SLGP_RAWPATH.0 as u32).is_err() {
                            continue;
                        }
                        let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
                        if n > 0 {
                            let dir = fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
                            out[i] = Some((PathBuf::from(String::from_utf16_lossy(&buf[..n])), dir));
                        }
                    }
                }
            }
            CoUninitialize();
            out
        })
        .join()
        .unwrap_or_else(|_| vec![None; n])
    }

    /// Where each .lnk points (None when it cannot be read). Runs on its
    /// own COM thread.
    pub fn link_targets(links: Vec<PathBuf>) -> Vec<Option<PathBuf>> {
        use windows::core::Interface;
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
        };
        use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};
        let n = links.len();
        std::thread::spawn(move || unsafe {
            let mut out = vec![None; links.len()];
            if CoInitializeEx(None, COINIT_APARTMENTTHREADED).is_err() {
                return out;
            }
            if let Ok(link) = CoCreateInstance::<_, IShellLinkW>(&ShellLink, None, CLSCTX_INPROC_SERVER) {
                if let Ok(file) = link.cast::<IPersistFile>() {
                    for (i, p) in links.iter().enumerate() {
                        let w: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
                        if file.Load(PCWSTR(w.as_ptr()), STGM_READ).is_err() {
                            continue;
                        }
                        let mut buf = [0u16; 1024];
                        if link.GetPath(&mut buf, std::ptr::null_mut(), 0).is_err() {
                            continue;
                        }
                        let n = buf.iter().position(|&c| c == 0).unwrap_or(0);
                        if n > 0 {
                            out[i] = Some(PathBuf::from(String::from_utf16_lossy(&buf[..n])));
                        }
                    }
                }
            }
            CoUninitialize();
            out
        })
        .join()
        .unwrap_or_else(|_| vec![None; n])
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    use std::path::Path;

    pub fn drives() -> Vec<Drive> {
        vec![Drive { path: "/".into(), name: "/".into(), drive_type: "fixed" }]
    }
    pub fn space(_: &Path) -> Option<Space> {
        None
    }
    pub fn shares(_: &str) -> std::io::Result<Vec<String>> {
        Ok(Vec::new())
    }
    pub fn servers() -> Vec<String> {
        Vec::new()
    }
    pub fn map_drive(_: isize) -> bool {
        false
    }
    pub fn disconnect(_: &str) -> std::io::Result<()> {
        Err(std::io::Error::other("Windows だけの機能"))
    }
    pub fn recent(_: usize) -> Vec<PathBuf> {
        Vec::new()
    }
    pub fn link_details(links: Vec<PathBuf>) -> Vec<Option<(PathBuf, bool)>> {
        links.iter().map(|p| std::fs::read_link(p).ok().map(|t| { let d = t.is_dir(); (t, d) })).collect()
    }

    pub fn link_targets(links: Vec<PathBuf>) -> Vec<Option<PathBuf>> {
        vec![None; links.len()]
    }
}

pub use imp::*;

/// `\\server` (no share): a computer on the network.
pub fn is_server(p: &str) -> bool {
    let s = p.trim_end_matches('\\');
    s.starts_with("\\\\") && s.len() > 2 && !s[2..].contains('\\')
}

pub const NETWORK: &str = "network:";
pub const RECENT: &str = "recent:";

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn server_paths() {
        assert!(is_server(r"\\nas"));
        assert!(is_server(r"\\nas\"));
        assert!(!is_server(r"\\nas\share"));
        assert!(!is_server(r"C:\"));
        assert!(!is_server(r"\\"));
    }
}
