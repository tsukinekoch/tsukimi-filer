//! The Windows Recycle Bin.

use std::io;
use std::path::PathBuf;

/// Send `paths` to the Recycle Bin. Windows warns by itself when an item
/// is too large for the bin and would be deleted for good instead.
#[cfg(windows)]
pub fn send(paths: &[PathBuf]) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING,
        FO_DELETE, SHFILEOPSTRUCTW,
    };
    // A list of paths, each ended by a null, the whole ended by another.
    let mut from: Vec<u16> = Vec::new();
    for p in paths {
        from.extend(p.as_os_str().encode_wide());
        from.push(0);
    }
    from.push(0);
    let flags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING;
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: PCWSTR(from.as_ptr()),
        fFlags: flags.0 as u16,
        ..Default::default()
    };
    let code = unsafe { SHFileOperationW(&mut op) };
    if code != 0 {
        return Err(io::Error::other(format!("Windows のごみ箱に送れませんでした (0x{code:x})")));
    }
    if op.fAnyOperationsAborted.as_bool() {
        return Err(io::Error::other("途中で取り消されました"));
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn send(paths: &[PathBuf]) -> io::Result<()> {
    let _ = paths;
    Err(io::Error::other("Windows のごみ箱は Windows でのみ使えます"))
}
