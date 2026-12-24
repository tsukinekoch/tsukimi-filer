//! File operations in places that need administrator rights (Program
//! Files, another user's folder…), done by Windows itself through
//! IFileOperation, which shows the usual "you need permission" prompt with
//! the shield button. These are not in Tsukimi's journal, so Ctrl+Z cannot
//! undo them; deletions go to the Windows Recycle Bin.

use std::path::PathBuf;

use serde::Deserialize;

#[derive(Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Op {
    Copy { paths: Vec<PathBuf>, dest: PathBuf },
    Move { paths: Vec<PathBuf>, dest: PathBuf },
    Delete { paths: Vec<PathBuf> },
    Rename { path: PathBuf, name: String },
    Mkdir { dest: PathBuf, name: String },
}

/// Run `op`; Ok(false) when the person cancelled.
#[cfg(windows)]
pub fn run(op: Op, hwnd: isize) -> Result<bool, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{
        FileOperation, IFileOperation, IShellItem, SHCreateItemFromParsingName, FOFX_RECYCLEONDELETE, FOFX_SHOWELEVATIONPROMPT,
        FOF_ALLOWUNDO, FOF_NOCONFIRMMKDIR,
    };

    fn item(p: &std::path::Path) -> windows::core::Result<IShellItem> {
        let w: Vec<u16> = dunce::simplified(p).as_os_str().encode_wide().chain(Some(0)).collect();
        unsafe { SHCreateItemFromParsingName(PCWSTR(w.as_ptr()), None) }
    }

    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(|e| e.message())?;
        let result = (|| -> windows::core::Result<bool> {
            let fo: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            fo.SetOwnerWindow(HWND(hwnd as *mut _))?;
            fo.SetOperationFlags(FOFX_SHOWELEVATIONPROMPT | FOF_NOCONFIRMMKDIR | FOF_ALLOWUNDO | FOFX_RECYCLEONDELETE)?;
            match &op {
                Op::Copy { paths, dest } => {
                    let d = item(dest)?;
                    for p in paths {
                        fo.CopyItem(&item(p)?, &d, PCWSTR::null(), None)?;
                    }
                }
                Op::Move { paths, dest } => {
                    let d = item(dest)?;
                    for p in paths {
                        fo.MoveItem(&item(p)?, &d, PCWSTR::null(), None)?;
                    }
                }
                Op::Delete { paths } => {
                    for p in paths {
                        fo.DeleteItem(&item(p)?, None)?;
                    }
                }
                Op::Rename { path, name } => fo.RenameItem(&item(path)?, &HSTRING::from(name.as_str()), None)?,
                Op::Mkdir { dest, name } => {
                    const DIRECTORY: u32 = 0x10;
                    fo.NewItem(&item(dest)?, DIRECTORY, &HSTRING::from(name.as_str()), PCWSTR::null(), None)?
                }
            }
            fo.PerformOperations()?;
            Ok(!fo.GetAnyOperationsAborted()?.as_bool())
        })();
        CoUninitialize();
        result.map_err(|e| e.message())
    })
    .join()
    .map_err(|_| "処理が止まった".to_string())?
}

#[cfg(not(windows))]
pub fn run(op: Op, _hwnd: isize) -> Result<bool, String> {
    let _ = op;
    Err("Windows だけの機能".into())
}
