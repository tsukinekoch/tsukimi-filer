//! Making Tsukimi the app that opens folders and Win+E, for this Windows
//! user only (HKCU), with a way back. The same keys the Files app uses:
//!
//! - `Software\Classes\Folder\shell\open\command` and `...\explore\command`
//! - `Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command` (Win+E)
//!
//! Each command gets an empty `DelegateExecute` value, which makes Windows
//! run the command line instead of Explorer's built-in handler. Whatever
//! was there before is saved and put back when this is turned off.

use std::path::Path;

use serde::{Deserialize, Serialize};

#[cfg(windows)]
const WIN_E_ROOT: &str = r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}";

#[cfg(windows)]
const KEYS: [(&str, bool); 3] = [
    (r"Software\Classes\Folder\shell\open\command", true),
    (r"Software\Classes\Folder\shell\explore\command", true),
    (r"Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command", false),
];

/// What a key held before Tsukimi changed it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Saved {
    pub key: String,
    pub existed: bool,
    pub command: Option<String>,
    pub delegate: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    pub supported: bool,
    /// Folders and Win+E open in Tsukimi.
    pub enabled: bool,
    /// Something else (another file manager) is set instead of Explorer.
    pub other: Option<String>,
}

#[cfg(windows)]
mod reg {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegDeleteValueW, RegGetValueW, RegSetValueExW, HKEY,
        HKEY_CURRENT_USER, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
    };

    fn w(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(Some(0)).collect()
    }

    /// A string value (`None` name = the default value), or None.
    pub fn get(key: &str, name: Option<&str>) -> Option<String> {
        let k = w(key);
        let n = name.map(w);
        let np = n.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null());
        let mut len = 0u32;
        unsafe {
            if RegGetValueW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), np, RRF_RT_REG_SZ, None, None, Some(&mut len)) != ERROR_SUCCESS {
                return None;
            }
            let mut buf = vec![0u16; (len as usize).div_ceil(2) + 1];
            if RegGetValueW(
                HKEY_CURRENT_USER,
                PCWSTR(k.as_ptr()),
                np,
                RRF_RT_REG_SZ,
                None,
                Some(buf.as_mut_ptr() as *mut _),
                Some(&mut len),
            ) != ERROR_SUCCESS
            {
                return None;
            }
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            Some(String::from_utf16_lossy(&buf[..end]))
        }
    }

    pub fn exists(key: &str) -> bool {
        use windows::Win32::System::Registry::{RegOpenKeyExW, KEY_READ};
        let k = w(key);
        let mut h = HKEY::default();
        unsafe {
            let ok = RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), None, KEY_READ, &mut h) == ERROR_SUCCESS;
            if ok {
                let _ = RegCloseKey(h);
            }
            ok
        }
    }

    pub fn set(key: &str, name: Option<&str>, value: &str) -> Result<(), String> {
        let k = w(key);
        let mut h = HKEY::default();
        unsafe {
            let r = RegCreateKeyExW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), None, None, REG_OPTION_NON_VOLATILE, KEY_WRITE, None, &mut h, None);
            if r != ERROR_SUCCESS {
                return Err(format!("レジストリに書けませんでした ({key}: {})", r.0));
            }
            let n = name.map(w);
            let np = n.as_ref().map(|n| PCWSTR(n.as_ptr())).unwrap_or(PCWSTR::null());
            let data = w(value);
            let bytes = std::slice::from_raw_parts(data.as_ptr() as *const u8, data.len() * 2);
            let r = RegSetValueExW(h, np, None, REG_SZ, Some(bytes));
            let _ = RegCloseKey(h);
            if r != ERROR_SUCCESS {
                return Err(format!("レジストリに書けませんでした ({key}: {})", r.0));
            }
        }
        Ok(())
    }

    pub fn delete_value(key: &str, name: &str) {
        use windows::Win32::System::Registry::{RegOpenKeyExW, KEY_SET_VALUE};
        let k = w(key);
        let n = w(name);
        let mut h = HKEY::default();
        unsafe {
            if RegOpenKeyExW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()), None, KEY_SET_VALUE, &mut h) == ERROR_SUCCESS {
                let _ = RegDeleteValueW(h, PCWSTR(n.as_ptr()));
                let _ = RegCloseKey(h);
            }
        }
    }

    pub fn delete_tree(key: &str) {
        let k = w(key);
        unsafe {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, PCWSTR(k.as_ptr()));
        }
    }

    pub fn notify() {
        use windows::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
        unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
    }
}

/// The verb key (`...\shell\open`) above a `...\command` key.
#[cfg(windows)]
fn verb_key(cmd_key: &str) -> &str {
    cmd_key.strip_suffix(r"\command").unwrap_or(cmd_key)
}

#[cfg(windows)]
pub fn status(exe: &Path) -> Status {
    let ours = exe.to_string_lossy().to_lowercase();
    let cur = reg::get(KEYS[0].0, None);
    let enabled = cur.as_ref().is_some_and(|c| c.to_lowercase().contains(&ours));
    Status { supported: true, enabled, other: cur.filter(|_| !enabled) }
}

#[cfg(windows)]
pub fn enable(exe: &Path, backup: &Path) -> Result<(), String> {
    if status(exe).enabled {
        return Ok(());
    }
    // Save what is there now, once, before touching anything.
    let mut saved: Vec<Saved> = KEYS
        .iter()
        .map(|(k, _)| Saved {
            key: k.to_string(),
            existed: reg::exists(verb_key(k)),
            command: reg::get(k, None),
            delegate: reg::get(k, Some("DelegateExecute")),
        })
        .collect();
    saved.push(Saved { key: WIN_E_ROOT.into(), existed: reg::exists(WIN_E_ROOT), ..Default::default() });
    let json = serde_json::to_vec_pretty(&saved).map_err(|e| e.to_string())?;
    std::fs::write(backup, json).map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy();
    for (k, with_arg) in KEYS {
        let cmd = if with_arg { format!("\"{exe}\" \"%1\"") } else { format!("\"{exe}\"") };
        reg::set(k, None, &cmd)?;
        reg::set(k, Some("DelegateExecute"), "")?;
    }
    reg::notify();
    Ok(())
}

#[cfg(windows)]
pub fn disable(exe: &Path, backup: &Path) -> Result<(), String> {
    let saved: Vec<Saved> = std::fs::read(backup)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let ours = exe.to_string_lossy().to_lowercase();
    for (k, _) in KEYS {
        // Only undo keys that still point at Tsukimi.
        let now = reg::get(k, None).unwrap_or_default().to_lowercase();
        if !now.contains(&ours) && !now.contains("tsukimi") {
            continue;
        }
        match saved.iter().find(|s| s.key == k) {
            Some(s) if s.existed => {
                match &s.command {
                    Some(c) => reg::set(k, None, c)?,
                    None => reg::delete_value(k, ""),
                }
                match &s.delegate {
                    Some(d) => reg::set(k, Some("DelegateExecute"), d)?,
                    None => reg::delete_value(k, "DelegateExecute"),
                }
            }
            _ => reg::delete_tree(verb_key(k)),
        }
    }
    // The per-user copy of Explorer's Win+E class did not exist before:
    // remove it entirely so nothing of ours shadows the system one.
    if !saved.iter().any(|s| s.key == WIN_E_ROOT && s.existed) && reg::get(KEYS[2].0, None).is_none() {
        reg::delete_tree(WIN_E_ROOT);
    }
    let _ = std::fs::remove_file(backup);
    reg::notify();
    Ok(())
}

#[cfg(not(windows))]
pub fn status(_exe: &Path) -> Status {
    Status { supported: false, enabled: false, other: None }
}

#[cfg(not(windows))]
pub fn enable(_exe: &Path, _backup: &Path) -> Result<(), String> {
    Err("Windows でのみ使えます".into())
}

#[cfg(not(windows))]
pub fn disable(_exe: &Path, _backup: &Path) -> Result<(), String> {
    Err("Windows でのみ使えます".into())
}
