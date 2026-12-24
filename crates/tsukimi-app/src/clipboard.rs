//! File clipboard. On Windows it is the real system clipboard (CF_HDROP
//! plus "Preferred DropEffect"), so files copied or cut in Explorer can be
//! pasted in Tsukimi and the other way round. Elsewhere it is in-process.

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct FileClip {
    pub paths: Vec<PathBuf>,
    pub cut: bool,
}

#[derive(Default)]
pub struct Clipboard {
    local: Mutex<FileClip>,
}

impl Clipboard {
    pub fn set(&self, clip: FileClip) -> Result<(), String> {
        #[cfg(windows)]
        win::set(&clip.paths, clip.cut)?;
        *self.local.lock().unwrap() = clip;
        Ok(())
    }

    pub fn get(&self) -> FileClip {
        #[cfg(windows)]
        {
            win::get().unwrap_or_default()
        }
        #[cfg(not(windows))]
        {
            self.local.lock().unwrap().clone()
        }
    }

    pub fn clear(&self) {
        #[cfg(windows)]
        win::clear();
        *self.local.lock().unwrap() = FileClip::default();
    }
}

#[cfg(windows)]
mod win {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::PathBuf;

    use windows::core::w;
    use windows::Win32::Foundation::{HANDLE, HGLOBAL, POINT};
    use windows::Win32::System::DataExchange::{
        CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, RegisterClipboardFormatW,
        SetClipboardData,
    };
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
    use windows::Win32::System::Ole::CF_HDROP;
    use windows::Win32::UI::Shell::{DragQueryFileW, DROPFILES, HDROP};

    use super::FileClip;

    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;
    const DROPEFFECT_LINK: u32 = 4;

    struct Open;
    impl Open {
        fn new() -> Result<Self, String> {
            // Another program may hold the clipboard for a moment.
            for _ in 0..10 {
                if unsafe { OpenClipboard(None) }.is_ok() {
                    return Ok(Open);
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err("クリップボードが他のアプリに使われている".into())
        }
    }
    impl Drop for Open {
        fn drop(&mut self) {
            let _ = unsafe { CloseClipboard() };
        }
    }

    unsafe fn global_with(bytes: &[u8]) -> Result<HGLOBAL, String> {
        let h = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(|e| e.to_string())?;
        let p = GlobalLock(h) as *mut u8;
        if p.is_null() {
            return Err("メモリを確保できなかった".into());
        }
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), p, bytes.len());
        let _ = GlobalUnlock(h);
        Ok(h)
    }

    pub fn set(paths: &[PathBuf], cut: bool) -> Result<(), String> {
        let mut wide: Vec<u16> = Vec::new();
        for p in paths {
            wide.extend(p.as_os_str().encode_wide());
            wide.push(0);
        }
        wide.push(0);
        let header = DROPFILES {
            pFiles: std::mem::size_of::<DROPFILES>() as u32,
            pt: POINT { x: 0, y: 0 },
            fNC: false.into(),
            fWide: true.into(),
        };
        let mut bytes = unsafe {
            std::slice::from_raw_parts(&header as *const DROPFILES as *const u8, std::mem::size_of::<DROPFILES>())
        }
        .to_vec();
        bytes.extend(wide.iter().flat_map(|c| c.to_le_bytes()));
        let effect: u32 = if cut { DROPEFFECT_MOVE } else { DROPEFFECT_COPY | DROPEFFECT_LINK };

        let _open = Open::new()?;
        unsafe {
            EmptyClipboard().map_err(|e| e.to_string())?;
            let h = global_with(&bytes)?;
            SetClipboardData(CF_HDROP.0 as u32, Some(HANDLE(h.0))).map_err(|e| e.to_string())?;
            let fmt = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            let h2 = global_with(&effect.to_le_bytes())?;
            SetClipboardData(fmt, Some(HANDLE(h2.0))).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn get() -> Option<FileClip> {
        let _open = Open::new().ok()?;
        unsafe {
            let h = GetClipboardData(CF_HDROP.0 as u32).ok()?;
            let hdrop = HDROP(h.0);
            let n = DragQueryFileW(hdrop, u32::MAX, None);
            let mut paths = Vec::new();
            for i in 0..n {
                let len = DragQueryFileW(hdrop, i, None) as usize;
                let mut buf = vec![0u16; len + 1];
                DragQueryFileW(hdrop, i, Some(&mut buf));
                buf.truncate(len);
                paths.push(PathBuf::from(OsString::from_wide(&buf)));
            }
            let fmt = RegisterClipboardFormatW(w!("Preferred DropEffect"));
            let cut = match GetClipboardData(fmt) {
                Ok(h) => {
                    let g = HGLOBAL(h.0);
                    let p = GlobalLock(g) as *const u32;
                    let v = if p.is_null() { DROPEFFECT_COPY } else { *p };
                    let _ = GlobalUnlock(g);
                    v & DROPEFFECT_MOVE != 0 && v & DROPEFFECT_COPY == 0
                }
                Err(_) => false,
            };
            Some(FileClip { paths, cut })
        }
    }

    pub fn clear() {
        if let Ok(_open) = Open::new() {
            let _ = unsafe { EmptyClipboard() };
        }
    }
}
