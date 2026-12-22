//! Files on the Windows clipboard, so copy and paste work both ways with
//! Explorer: CF_HDROP holds the paths, and "Preferred DropEffect" says
//! whether they were cut (move) or copied.
//!
//! On other systems there is no shared file clipboard; the window keeps its
//! own and these functions do nothing.

use std::path::PathBuf;

use serde::Serialize;

#[derive(Serialize)]
pub struct ClipFiles {
    pub paths: Vec<PathBuf>,
    pub cut: bool,
}

#[cfg(windows)]
mod imp {
    use super::*;
    use clipboard_win::{formats, raw, Clipboard};

    const DROPEFFECT_COPY: u32 = 1;
    const DROPEFFECT_MOVE: u32 = 2;

    fn drop_effect_format() -> Option<u32> {
        raw::register_format("Preferred DropEffect").map(|f| f.get())
    }

    pub fn write(paths: &[PathBuf], cut: bool) -> Result<(), String> {
        let _open = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        raw::empty().map_err(|e| e.to_string())?;
        let names: Vec<String> = paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        raw::set_file_list(&names).map_err(|e| e.to_string())?;
        if let Some(fmt) = drop_effect_format() {
            let effect = if cut {
                DROPEFFECT_MOVE
            } else {
                DROPEFFECT_COPY
            };
            raw::set_without_clear(fmt, &effect.to_le_bytes()).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn read() -> Result<Option<ClipFiles>, String> {
        if !raw::is_format_avail(formats::CF_HDROP) {
            return Ok(None);
        }
        let _open = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        raw::get_file_list_path(&mut paths).map_err(|e| e.to_string())?;
        let mut cut = false;
        if let Some(fmt) = drop_effect_format().filter(|f| raw::is_format_avail(*f)) {
            let mut buf = Vec::new();
            if raw::get_vec(fmt, &mut buf).is_ok() && buf.len() >= 4 {
                cut = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) & DROPEFFECT_MOVE != 0;
            }
        }
        Ok(Some(ClipFiles { paths, cut }))
    }

    /// After a cut is pasted the files are gone from where the clipboard
    /// says; clear it so a second paste does not fail.
    pub fn clear() -> Result<(), String> {
        let _open = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        raw::empty().map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn write(_paths: &[PathBuf], _cut: bool) -> Result<(), String> {
        Ok(())
    }
    pub fn read() -> Result<Option<ClipFiles>, String> {
        Ok(None)
    }
    pub fn clear() -> Result<(), String> {
        Ok(())
    }
}

pub use imp::{clear, read, write};
