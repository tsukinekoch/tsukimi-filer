//! Windows of the app, the tray icon, and what happens when Tsukimi is
//! started again (from Win+E, a folder double-click, or the command line)
//! while it is already running.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

static NEXT: AtomicU64 = AtomicU64::new(1);

/// Keep running in the tray when the last window closes.
pub static RESIDENT: AtomicBool = AtomicBool::new(true);

/// What a launch asked for.
#[derive(Debug, Default, PartialEq)]
pub struct Launch {
    /// A folder (or a file, whose folder is opened) to show.
    pub path: Option<String>,
    /// Started with Windows: stay in the tray without a window.
    pub background: bool,
}

pub fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Launch {
    let mut out = Launch::default();
    for a in args.into_iter().skip(1) {
        match a.as_str() {
            "--background" => out.background = true,
            s if s.starts_with("--") => {}
            s if out.path.is_none() && !s.is_empty() => out.path = Some(s.to_owned()),
            _ => {}
        }
    }
    out
}

/// A shell location Tsukimi cannot show itself ("::{GUID}" such as This PC,
/// the Recycle Bin or the Control Panel, "shell:..." names, or something
/// that is not a folder on disk).
fn is_virtual(p: &str) -> bool {
    p.starts_with("::") || p.to_ascii_lowercase().starts_with("shell:") || !Path::new(p).exists()
}

/// Open a new window, showing `path` (or the home folder).
pub fn open_window(app: &AppHandle, path: Option<&str>) -> tauri::Result<()> {
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let label = if n == 1 && app.get_webview_window("main").is_none() { "main".to_owned() } else { format!("w{n}") };
    let mut url = "index.html".to_owned();
    if let Some(p) = path {
        url.push_str("?path=");
        url.push_str(&percent_encoding::utf8_percent_encode(p, percent_encoding::NON_ALPHANUMERIC).to_string());
    }
    let conf = app.config().app.windows.first().cloned();
    let mut b = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()));
    if let Some(c) = conf {
        b = b
            .title(c.title)
            .inner_size(c.width, c.height)
            .min_inner_size(c.min_width.unwrap_or(640.0), c.min_height.unwrap_or(400.0));
    }
    // Every window must get the same arguments (they share one WebView2
    // process). The first part is wry's default, which this replaces.
    #[cfg(windows)]
    {
        let mut args = String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
        // The person can turn the GPU off (settings), to rule it out when the
        // screen stutters.
        if !gpu_on() {
            args.push_str(" --disable-gpu --disable-gpu-compositing");
        }
        // For the end-to-end test (CI): open WebView2's debugging port so the
        // window can be driven.
        if let Some(port) = std::env::var("TSUKIMI_DEBUG_PORT").ok().filter(|p| p.parse::<u16>().is_ok()) {
            args.push_str(&format!(" --remote-debugging-port={port}"));
        }
        b = b.additional_browser_args(&args);
    }
    let w = b.build()?;
    fit_to_work_area(&w);
    let _ = w.set_focus();
    Ok(())
}

/// Keep the whole window off the taskbar: with display scaling the default
/// size, placed where Windows cascades it, can run past the screen's bottom.
fn fit_to_work_area(w: &tauri::WebviewWindow) {
    let (Ok(Some(m)), Ok(pos), Ok(outer), Ok(inner)) = (w.current_monitor(), w.outer_position(), w.outer_size(), w.inner_size()) else { return };
    let a = m.work_area();
    let (ax, ay, aw, ah) = (a.position.x, a.position.y, a.size.width as i32, a.size.height as i32);
    let (ow, oh) = (outer.width as i32, outer.height as i32);
    let (nw, nh) = (ow.min(aw), oh.min(ah));
    let nx = pos.x.min(ax + aw - nw).max(ax);
    let ny = pos.y.min(ay + ah - nh).max(ay);
    if (nw, nh) != (ow, oh) {
        let _ = w.set_size(tauri::PhysicalSize::new((inner.width as i32 - (ow - nw)).max(1) as u32, (inner.height as i32 - (oh - nh)).max(1) as u32));
    }
    if (nx, ny) != (pos.x, pos.y) {
        let _ = w.set_position(tauri::PhysicalPosition::new(nx, ny));
    }
}

/// settings.json `system.gpu` (on unless set to false). Read when a window
/// is made, so a change applies after Tsukimi is opened again.
#[cfg(windows)]
fn gpu_on() -> bool {
    let p = tsukimi_core::default_data_dir().join("settings.json");
    let v: serde_json::Value = std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    v["system"]["gpu"].as_bool() != Some(false)
}

/// The window the person used last, if any is open.
fn focused_or_any(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let all = app.webview_windows();
    all.values().find(|w| w.is_focused().unwrap_or(false)).cloned().or_else(|| all.values().next().cloned())
}

/// Handle a launch: `in_tab` opens a path as a tab of the current window
/// (when there is one) instead of a new window.
pub fn handle_launch(app: &AppHandle, launch: Launch, in_tab: bool) {
    if let Some(p) = &launch.path {
        if is_virtual(p) {
            open_in_explorer(app, p);
            if focused_or_any(app).is_some() {
                return;
            }
            if launch.background {
                return;
            }
            let _ = open_window(app, None);
            return;
        }
    }
    if launch.background && launch.path.is_none() {
        return;
    }
    let path = launch.path.map(|p| folder_of(&p));
    match (path, focused_or_any(app)) {
        (Some(p), Some(w)) if in_tab => {
            let _ = w.emit_to(w.label(), "open-path", p);
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        (p, _) => {
            let _ = open_window(app, p.as_deref());
        }
    }
}

/// A file opens its folder.
fn folder_of(p: &str) -> String {
    let path = Path::new(p);
    if path.is_file() {
        path.parent().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_owned())
    } else {
        p.to_owned()
    }
}

/// Places Tsukimi cannot show go to Explorer. When Tsukimi is the default
/// folder app, Explorer may hand the same place straight back; a guard
/// file stops that from bouncing forever.
fn open_in_explorer(app: &AppHandle, p: &str) {
    let guard: PathBuf = tsukimi_core::default_data_dir().join("explorer-bounce");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    if let Ok(prev) = std::fs::read_to_string(&guard) {
        if let Some((t, last)) = prev.split_once('\n') {
            if last == p && now.saturating_sub(t.parse().unwrap_or(0)) < 5000 {
                if let Some(w) = focused_or_any(app) {
                    let _ = w.emit_to(w.label(), "notice", format!("「{p}」は Tsukimi でもエクスプローラーでも開けなかった"));
                }
                return;
            }
        }
    }
    let _ = std::fs::write(&guard, format!("{now}\n{p}"));
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("explorer.exe").arg(p).spawn();
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
pub fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let new = MenuItem::with_id(app, "new", "新しいウィンドウ", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Tsukimi を終了", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&new, &quit])?;
    let mut b = TrayIconBuilder::with_id("tsukimi")
        .tooltip("Tsukimi")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, ev| match ev.id().as_ref() {
            "new" => {
                let _ = open_window(app, None);
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, ev| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                let app = tray.app_handle();
                match focused_or_any(app) {
                    Some(w) => {
                        let _ = w.unminimize();
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                    None => {
                        let _ = open_window(app, None);
                    }
                }
            }
        });
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone());
    }
    b.build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Launch {
        parse_args(a.iter().map(|s| s.to_string()))
    }

    #[test]
    fn launch_args() {
        assert_eq!(args(&["exe"]), Launch::default());
        assert_eq!(args(&["exe", "--background"]), Launch { path: None, background: true });
        assert_eq!(args(&["exe", "C:\\Users"]).path.as_deref(), Some("C:\\Users"));
        assert_eq!(args(&["exe", "--x", "D:\\", "E:\\"]).path.as_deref(), Some("D:\\"));
    }
}
