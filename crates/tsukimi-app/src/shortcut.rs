//! Windows shortcuts (.lnk files).

use std::io;
use std::path::Path;

/// Write a shortcut at `at` that points to `target`.
#[cfg(windows)]
pub fn create(target: &Path, at: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, IPersistFile, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink};

    fn wide(p: &Path) -> Vec<u16> {
        dunce::simplified(p).as_os_str().encode_wide().chain(Some(0)).collect()
    }
    let to_io = |e: windows::core::Error| io::Error::other(e.message().to_string());
    let (target, at) = (target.to_owned(), at.to_owned());
    // COM on a thread of its own, so the caller's thread state never matters.
    std::thread::spawn(move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(to_io)?;
        let result = (|| {
            let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).map_err(to_io)?;
            let t = wide(&target);
            link.SetPath(PCWSTR(t.as_ptr())).map_err(to_io)?;
            if let Some(dir) = target.parent() {
                let d = wide(dir);
                link.SetWorkingDirectory(PCWSTR(d.as_ptr())).map_err(to_io)?;
            }
            let file: IPersistFile = link.cast().map_err(to_io)?;
            let a = wide(&at);
            file.Save(PCWSTR(a.as_ptr()), true).map_err(to_io)
        })();
        CoUninitialize();
        result
    })
    .join()
    .map_err(|_| io::Error::other("shortcut thread panicked"))?
}

#[cfg(not(windows))]
pub fn create(target: &Path, at: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, at)
}
