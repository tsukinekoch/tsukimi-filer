//! Dragging files out of Tsukimi into other apps, the way Explorer does it:
//! the shell's own data object for the files (CF_HDROP, shell ID lists…),
//! the file's own picture under the pointer, and room for the target's
//! "コピー" text.

use std::path::PathBuf;

/// How a drag out ended.
#[derive(serde::Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[cfg_attr(not(windows), allow(dead_code))]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// The target took the files.
    Dropped,
    /// Released over something that did not take them.
    Refused,
    /// Esc.
    Cancelled,
}

#[cfg(windows)]
mod imp {
    use super::Outcome;
    use std::cell::Cell;
    use std::rc::Rc;
    use std::path::PathBuf;
    use windows::core::{implement, Result, BOOL, HRESULT, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, DRAGDROP_S_CANCEL, DRAGDROP_S_DROP, DRAGDROP_S_USEDEFAULTCURSORS, POINT, SIZE};
    use windows::Win32::Graphics::Gdi::{DeleteObject, GetObjectW, BITMAP, HGDIOBJ};
    use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, IDataObject, CLSCTX_INPROC_SERVER};
    use windows::Win32::System::Ole::{
        DoDragDrop, IDropSource, IDropSource_Impl, OleInitialize, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_LINK, DROPEFFECT_MOVE,
    };
    use windows::Win32::System::SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS};
    use windows::Win32::UI::Shell::Common::ITEMIDLIST;
    use windows::Win32::UI::Shell::{
        BHID_DataObject, CLSID_DragDropHelper, IDragSourceHelper2, IShellItemArray, IShellItemImageFactory, ILCreateFromPathW,
        SHCreateItemFromParsingName, SHCreateShellItemArrayFromIDLists, DSH_ALLOWDROPDESCRIPTIONTEXT, SHDRAGIMAGE,
        SIIGBF_BIGGERSIZEOK,
    };

    #[implement(IDropSource)]
    struct Source {
        escaped: Rc<Cell<bool>>,
    }

    impl IDropSource_Impl for Source_Impl {
        fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
            if escape.as_bool() {
                self.escaped.set(true);
                DRAGDROP_S_CANCEL
            } else if keys & MK_LBUTTON == MODIFIERKEYS_FLAGS(0) {
                DRAGDROP_S_DROP
            } else {
                HRESULT(0)
            }
        }
        fn GiveFeedback(&self, _effect: DROPEFFECT) -> HRESULT {
            DRAGDROP_S_USEDEFAULTCURSORS
        }
    }

    fn wide(p: &std::path::Path) -> Vec<u16> {
        // The shell cannot parse the verbatim \\?\ form.
        let s = p.to_string_lossy();
        let s = s.strip_prefix(r"\\?\UNC\").map(|r| format!(r"\\{r}")).unwrap_or_else(|| s.strip_prefix(r"\\?\").unwrap_or(&s).to_owned());
        s.replace('/', "\\").encode_utf16().chain(Some(0)).collect()
    }

    fn data_object(paths: &[PathBuf]) -> Result<IDataObject> {
        unsafe {
            let mut ids: Vec<*const ITEMIDLIST> = vec![];
            for p in paths {
                let w = wide(p);
                let id = ILCreateFromPathW(PCWSTR(w.as_ptr()));
                if id.is_null() {
                    for i in &ids { CoTaskMemFree(Some(*i as _)); }
                    return Err(windows::core::Error::from_thread());
                }
                ids.push(id);
            }
            let arr: Result<IShellItemArray> = SHCreateShellItemArrayFromIDLists(&ids);
            for i in &ids { CoTaskMemFree(Some(*i as _)); }
            arr?.BindToHandler(None, &BHID_DataObject)
        }
    }

    /// The file's own picture (thumbnail or icon), as Explorer shows it.
    fn picture(path: &std::path::Path, size: i32) -> Option<SHDRAGIMAGE> {
        unsafe {
            let w = wide(path);
            let f: IShellItemImageFactory = SHCreateItemFromParsingName(PCWSTR(w.as_ptr()), None).ok()?;
            let bmp = f.GetImage(SIZE { cx: size, cy: size }, SIIGBF_BIGGERSIZEOK).ok()?;
            let mut bm = BITMAP::default();
            if GetObjectW(HGDIOBJ(bmp.0), std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _)) == 0 {
                let _ = DeleteObject(HGDIOBJ(bmp.0));
                return None;
            }
            Some(SHDRAGIMAGE {
                sizeDragImage: SIZE { cx: bm.bmWidth, cy: bm.bmHeight },
                // The pointer at the middle, a little above the bottom.
                ptOffset: POINT { x: bm.bmWidth / 2, y: bm.bmHeight * 3 / 4 },
                hbmpDragImage: bmp,
                crColorKey: COLORREF(0xFFFF_FFFF),
            })
        }
    }

    pub fn run(paths: Vec<PathBuf>, move_mode: bool) -> Result<Outcome> {
        unsafe {
            let _ = OleInitialize(None);
            let data = data_object(&paths)?;
            if let Some(img) = paths.first().and_then(|p| picture(p, 96)) {
                if let Ok(h) = CoCreateInstance::<_, IDragSourceHelper2>(&CLSID_DragDropHelper, None, CLSCTX_INPROC_SERVER) {
                    // Lets the target show "コピー" / "移動" under the picture.
                    let _ = h.SetFlags(DSH_ALLOWDROPDESCRIPTIONTEXT.0 as u32);
                    if h.InitializeFromBitmap(&img, &data).is_err() {
                        let _ = DeleteObject(HGDIOBJ(img.hbmpDragImage.0));
                    }
                }
            }
            let escaped = Rc::new(Cell::new(false));
            let src: IDropSource = Source { escaped: escaped.clone() }.into();
            // Like a copy from Explorer: the target may copy or link; a move
            // only when asked for (Shift), so nothing leaves without the journal.
            let allowed = if move_mode { DROPEFFECT_MOVE } else { DROPEFFECT_COPY | DROPEFFECT_LINK };
            let mut effect = DROPEFFECT(0);
            let hr = DoDragDrop(&data, &src, allowed, &mut effect);
            let escaped = escaped.get();
            Ok(if hr == DRAGDROP_S_DROP && effect != DROPEFFECT(0) {
                Outcome::Dropped
            } else if escaped {
                Outcome::Cancelled
            } else {
                Outcome::Refused
            })
        }
    }
}

/// Runs the drag; must be called on the window's main (UI) thread.
#[cfg(windows)]
pub fn run(paths: Vec<PathBuf>, move_mode: bool) -> Result<Outcome, String> {
    for p in &paths {
        std::fs::metadata(p).map_err(|e| format!("{}: {e}", p.display()))?;
    }
    imp::run(paths, move_mode).map_err(|e| e.to_string())
}

#[cfg(not(windows))]
pub fn run(_paths: Vec<PathBuf>, _move_mode: bool) -> Result<Outcome, String> {
    Err("この OS では他のアプリへのドラッグに未対応".into())
}
