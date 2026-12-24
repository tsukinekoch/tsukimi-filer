//! The Windows shell's own context menu ("Open with", "Send to", 7-Zip,
//! Git, …) and the Properties dialog, for files Tsukimi shows.
//!
//! The menu lives on a thread of its own, with a hidden window that owns
//! it and passes the owner-drawn submenu messages to the shell, so a slow
//! shell extension never freezes Tsukimi's window.

use std::path::PathBuf;

/// Show the shell menu at the mouse pointer. With `verb`, run that verb
/// (for example "properties") without showing a menu. `extended` adds the
/// Shift+right-click entries.
#[cfg(windows)]
pub fn show(paths: Vec<PathBuf>, verb: Option<String>, extended: bool) -> Result<bool, String> {
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::Builder::new()
        .name("shell-menu".into())
        .spawn(move || {
            let _ = tx.send(imp::run(&paths, verb.as_deref(), extended));
        })
        .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

#[cfg(not(windows))]
pub fn show(paths: Vec<PathBuf>, verb: Option<String>, extended: bool) -> Result<bool, String> {
    let _ = (paths, verb, extended);
    Err("Windows のメニューは Windows でのみ使えます".into())
}

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Path, PathBuf};

    use windows::core::{Interface, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        IContextMenu, IContextMenu2, IContextMenu3, IShellFolder, ILFindLastID, SHBindToParent,
        SHParseDisplayName, CMF_EXTENDEDVERBS, CMF_NORMAL, CMIC_MASK_PTINVOKE, CMINVOKECOMMANDINFO,
        CMINVOKECOMMANDINFOEX,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreatePopupMenu, CreateWindowExW, DefWindowProcW, DestroyMenu, DestroyWindow, DispatchMessageW,
        GetCursorPos, PeekMessageW, PostMessageW, RegisterClassW, SetForegroundWindow, TranslateMessage,
        TrackPopupMenuEx, MSG, PM_REMOVE, SW_SHOWNORMAL, TPM_RETURNCMD, TPM_RIGHTBUTTON, WINDOW_EX_STYLE,
        WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR, WM_NULL, WNDCLASSW, WS_POPUP,
    };

    const FIRST_ID: u32 = 1;
    const LAST_ID: u32 = 0x7FFF;
    const CMIC_MASK_UNICODE: u32 = 0x4000;

    thread_local! {
        static MENU2: RefCell<Option<IContextMenu2>> = const { RefCell::new(None) };
        static MENU3: RefCell<Option<IContextMenu3>> = const { RefCell::new(None) };
    }

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(Some(0)).collect()
    }

    /// Parsed item ids, freed on drop.
    struct Pidls(Vec<*mut ITEMIDLIST>);
    impl Drop for Pidls {
        fn drop(&mut self) {
            for p in &self.0 {
                unsafe { CoTaskMemFree(Some(*p as *const _)) };
            }
        }
    }

    fn parent_of(p: &Path) -> Option<PathBuf> {
        p.parent().map(Path::to_path_buf)
    }

    pub fn run(paths: &[PathBuf], verb: Option<&str>, extended: bool) -> Result<bool, String> {
        if paths.is_empty() {
            return Ok(false);
        }
        let parent = parent_of(&paths[0]);
        if paths.iter().any(|p| parent_of(p) != parent) {
            return Err("別々のフォルダにあるファイルには、まとめて Windows のメニューを出せません".into());
        }
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok().map_err(|e| e.to_string())?;
            let result = run_com(paths, verb, extended);
            MENU2.with(|m| m.borrow_mut().take());
            MENU3.with(|m| m.borrow_mut().take());
            CoUninitialize();
            result
        }
    }

    unsafe fn run_com(paths: &[PathBuf], verb: Option<&str>, extended: bool) -> Result<bool, String> {
        let err = |e: windows::core::Error| e.message().to_string();
        let mut pidls = Pidls(Vec::new());
        for p in paths {
            let shown = dunce::simplified(p);
            let w = wide(shown.as_os_str());
            let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
            SHParseDisplayName(PCWSTR(w.as_ptr()), None, &mut pidl, 0, None).map_err(err)?;
            pidls.0.push(pidl);
        }
        let folder: IShellFolder = SHBindToParent(pidls.0[0], None).map_err(err)?;
        let children: Vec<*const ITEMIDLIST> = pidls.0.iter().map(|p| ILFindLastID(*p) as *const _).collect();

        let hwnd = owner_window()?;
        let cm: IContextMenu = folder.GetUIObjectOf(hwnd, &children, None).map_err(err)?;
        MENU2.with(|m| *m.borrow_mut() = cm.cast::<IContextMenu2>().ok());
        MENU3.with(|m| *m.borrow_mut() = cm.cast::<IContextMenu3>().ok());

        let menu = CreatePopupMenu().map_err(err)?;
        let flags = CMF_NORMAL | if extended { CMF_EXTENDEDVERBS } else { 0 };
        let qr = cm.QueryContextMenu(menu, 0, FIRST_ID, LAST_ID, flags);
        if qr.is_err() {
            let _ = DestroyMenu(menu);
            let _ = DestroyWindow(hwnd);
            return Err(windows::core::Error::from_hresult(qr).message().to_string());
        }

        let mut pt = POINT::default();
        let _ = GetCursorPos(&mut pt);
        let verb_c = verb.map(|v| std::ffi::CString::new(v).unwrap_or_default());
        let verb_w: Option<Vec<u16>> = verb.map(|v| v.encode_utf16().chain(Some(0)).collect());
        let chosen: Option<(PCSTR, PCWSTR)> = match (&verb_c, &verb_w) {
            (Some(c), Some(w)) => Some((PCSTR(c.as_ptr() as *const u8), PCWSTR(w.as_ptr()))),
            _ => {
                let _ = SetForegroundWindow(hwnd);
                let cmd = TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, pt.x, pt.y, hwnd, None).0 as u32;
                let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
                if cmd >= FIRST_ID {
                    let id = (cmd - FIRST_ID) as usize;
                    Some((PCSTR(id as *const u8), PCWSTR(id as *const u16)))
                } else {
                    None
                }
            }
        };

        let mut ran = false;
        if let Some((a, w)) = chosen {
            let dir = paths[0].parent().map(|d| wide(dunce::simplified(d).as_os_str()));
            let info = CMINVOKECOMMANDINFOEX {
                cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                hwnd,
                lpVerb: a,
                lpVerbW: w,
                lpDirectoryW: dir.as_ref().map(|d| PCWSTR(d.as_ptr())).unwrap_or(PCWSTR::null()),
                nShow: SW_SHOWNORMAL.0,
                ptInvoke: pt,
                ..Default::default()
            };
            cm.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO).map_err(err)?;
            ran = true;
            // Some handlers (Properties, "Open with") keep working on this
            // thread for a moment after InvokeCommand returns.
            pump_for(std::time::Duration::from_millis(1500));
        }
        let _ = DestroyMenu(menu);
        let _ = DestroyWindow(hwnd);
        Ok(ran)
    }

    unsafe fn pump_for(d: std::time::Duration) {
        let until = std::time::Instant::now() + d;
        let mut msg = MSG::default();
        while std::time::Instant::now() < until {
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            std::thread::sleep(std::time::Duration::from_millis(15));
        }
    }

    unsafe fn owner_window() -> Result<HWND, String> {
        let instance = GetModuleHandleW(None).map_err(|e| e.message().to_string())?;
        let class: Vec<u16> = "TsukimiShellMenu\0".encode_utf16().collect();
        let wc = WNDCLASSW {
            lpfnWndProc: Some(wndproc),
            hInstance: instance.into(),
            lpszClassName: PCWSTR(class.as_ptr()),
            ..Default::default()
        };
        // Registering twice fails harmlessly; the first registration stays.
        RegisterClassW(&wc);
        CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            None,
            None,
            Some(instance.into()),
            None,
        )
        .map_err(|e| e.message().to_string())
    }

    unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
        if matches!(msg, WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR) {
            let mut out = LRESULT(0);
            let handled = MENU3.with(|m| {
                m.borrow().as_ref().map(|c| c.HandleMenuMsg2(msg, wp, lp, Some(&mut out)).is_ok())
            });
            match handled {
                Some(true) => return out,
                Some(false) => {}
                None => {
                    let ok = MENU2.with(|m| m.borrow().as_ref().map(|c| c.HandleMenuMsg(msg, wp, lp).is_ok()));
                    if ok == Some(true) {
                        return LRESULT(0);
                    }
                }
            }
        }
        DefWindowProcW(hwnd, msg, wp, lp)
    }
}
