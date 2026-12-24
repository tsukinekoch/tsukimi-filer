//! Explorer's own right-click menu for files (Windows only): the entries
//! other apps add (7-Zip, "Open with", "Send to", cloud sync, ...).
//!
//! Changes made through this menu are done by Windows or the other app,
//! not by Tsukimi's engine, so they are not in the journal and Ctrl+Z
//! cannot take them back.

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::os::windows::ffi::OsStrExt;
    use std::path::PathBuf;

    use windows::core::{Interface, PCSTR, PCWSTR};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::System::Com::{CoInitializeEx, CoTaskMemFree, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        DefSubclassProc, IContextMenu, IContextMenu2, IContextMenu3, IShellFolder,
        RemoveWindowSubclass, SHBindToParent, SHParseDisplayName, SetWindowSubclass,
        CMF_EXTENDEDVERBS, CMF_NORMAL, CMIC_MASK_PTINVOKE, CMINVOKECOMMANDINFO,
        CMINVOKECOMMANDINFOEX,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreatePopupMenu, DestroyMenu, SetForegroundWindow, TrackPopupMenuEx, SW_SHOWNORMAL,
        TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_DRAWITEM, WM_INITMENUPOPUP, WM_MEASUREITEM, WM_MENUCHAR,
    };

    /// CMIC_MASK_UNICODE: lpVerbW is filled in (same value as SEE_MASK_UNICODE).
    const CMIC_MASK_UNICODE: u32 = 0x4000;
    const FIRST_ID: u32 = 1;
    const LAST_ID: u32 = 0x7FFF;
    const SUBCLASS_ID: usize = 0x7473_6b6d; // "tskm"

    thread_local! {
        // The menu being shown, for the window procedure: submenus such as
        // "Send to" and "New" are filled in only when asked through it.
        static ACTIVE: RefCell<Option<IContextMenu>> = const { RefCell::new(None) };
    }

    unsafe extern "system" fn subclass(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if matches!(
            msg,
            WM_INITMENUPOPUP | WM_DRAWITEM | WM_MEASUREITEM | WM_MENUCHAR
        ) {
            let handled = ACTIVE.with(|a| {
                let a = a.borrow();
                let cm = a.as_ref()?;
                if let Ok(cm3) = cm.cast::<IContextMenu3>() {
                    let mut result = LRESULT(0);
                    if unsafe { cm3.HandleMenuMsg2(msg, wparam, lparam, Some(&mut result)) }.is_ok()
                    {
                        return Some(result);
                    }
                } else if let Ok(cm2) = cm.cast::<IContextMenu2>() {
                    if unsafe { cm2.HandleMenuMsg(msg, wparam, lparam) }.is_ok() {
                        return Some(LRESULT(0));
                    }
                }
                None
            });
            if let Some(r) = handled {
                return r;
            }
        }
        unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) }
    }

    struct Pidls(Vec<*mut ITEMIDLIST>);
    impl Drop for Pidls {
        fn drop(&mut self) {
            for p in &self.0 {
                unsafe { CoTaskMemFree(Some(*p as *const _)) };
            }
        }
    }

    fn wide(s: &std::ffi::OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// Show the menu at screen point (x, y) and run what is picked. Must run
    /// on the thread that owns `hwnd`. Returns whether something was run.
    pub fn show(
        hwnd: isize,
        paths: &[PathBuf],
        x: i32,
        y: i32,
        extended: bool,
    ) -> Result<bool, String> {
        let hwnd = HWND(hwnd as *mut _);
        let parent = paths
            .first()
            .and_then(|p| p.parent())
            .ok_or("nothing to show a menu for")?;
        if paths.iter().any(|p| p.parent() != Some(parent)) {
            return Err("the items are in different folders".into());
        }
        unsafe {
            // Already initialized by the webview on this thread; harmless if so.
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);

            let mut pidls = Pidls(Vec::new());
            for p in paths {
                let w = wide(p.as_os_str());
                let mut pidl: *mut ITEMIDLIST = std::ptr::null_mut();
                SHParseDisplayName(PCWSTR(w.as_ptr()), None, &mut pidl, 0, None)
                    .map_err(|e| e.to_string())?;
                pidls.0.push(pidl);
            }
            let mut children: Vec<*const ITEMIDLIST> = Vec::new();
            let mut folder: Option<IShellFolder> = None;
            for &pidl in &pidls.0 {
                let mut last: *mut ITEMIDLIST = std::ptr::null_mut();
                let f: IShellFolder =
                    SHBindToParent(pidl, Some(&mut last)).map_err(|e| e.to_string())?;
                children.push(last as *const _);
                folder.get_or_insert(f);
            }
            let folder = folder.ok_or("no folder")?;
            let cm: IContextMenu = folder
                .GetUIObjectOf(hwnd, &children, None)
                .map_err(|e| e.to_string())?;

            let menu = CreatePopupMenu().map_err(|e| e.to_string())?;
            let flags = CMF_NORMAL | if extended { CMF_EXTENDEDVERBS } else { 0 };
            let hr = cm.QueryContextMenu(menu, 0, FIRST_ID, LAST_ID, flags);
            if hr.is_err() {
                let _ = DestroyMenu(menu);
                return Err(hr.message());
            }

            ACTIVE.with(|a| *a.borrow_mut() = Some(cm.clone()));
            let subclassed = SetWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID, 0).as_bool();
            let _ = SetForegroundWindow(hwnd);
            let picked =
                TrackPopupMenuEx(menu, (TPM_RETURNCMD | TPM_RIGHTBUTTON).0, x, y, hwnd, None).0
                    as u32;
            if subclassed {
                let _ = RemoveWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID);
            }
            ACTIVE.with(|a| *a.borrow_mut() = None);

            let mut ran = false;
            if picked >= FIRST_ID {
                let verb = (picked - FIRST_ID) as usize;
                let info = CMINVOKECOMMANDINFOEX {
                    cbSize: std::mem::size_of::<CMINVOKECOMMANDINFOEX>() as u32,
                    fMask: CMIC_MASK_UNICODE | CMIC_MASK_PTINVOKE,
                    hwnd,
                    lpVerb: PCSTR(verb as *const u8),
                    lpVerbW: PCWSTR(verb as *const u16),
                    nShow: SW_SHOWNORMAL.0,
                    ptInvoke: POINT { x, y },
                    ..Default::default()
                };
                let r = cm.InvokeCommand(&info as *const _ as *const CMINVOKECOMMANDINFO);
                let _ = DestroyMenu(menu);
                r.map_err(|e| e.to_string())?;
                ran = true;
            } else {
                let _ = DestroyMenu(menu);
            }
            drop(pidls);
            Ok(ran)
        }
    }
}

#[cfg(windows)]
pub use imp::show;

#[cfg(not(windows))]
pub fn show(
    _hwnd: isize,
    _paths: &[std::path::PathBuf],
    _x: i32,
    _y: i32,
    _extended: bool,
) -> Result<bool, String> {
    Err("Explorer's menu is only on Windows".into())
}
