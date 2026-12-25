//! Probe for "Tsukimi in place of the standard file dialog": waits for a
//! standard Save/Open dialog of any other app, then runs a script of steps
//! on it from the outside (nothing is loaded into the other app).
//!
//! `watch "<step>;<step>;..."`, steps:
//!   info            print the dialog's controls (types, name box, buttons)
//!   overlay         cover the dialog with our own window (stand-in for Tsukimi)
//!   shot:<name>     screenshot, printed as base64 PNG lines
//!   wait:<ms>       pump messages for a while
//!   fill:<text>     put text in the file name box
//!   ok / cancel     press the dialog's OK / Cancel button
//!   confirm         print the popup the dialog opened (overwrite prompt)
//!   confirm-close   close that popup (answers "no")
//!   die             exit at once, overlay still up (as if Tsukimi crashed)
//! With `scan` first, a dialog already open is taken too.

#[cfg(windows)]
mod imp {
    use std::cell::RefCell;
    use std::time::{Duration, Instant};
    use windows::core::*;
    use windows::Win32::Foundation::*;
    use windows::Win32::Graphics::Gdi::*;
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::*;
    use windows::Win32::UI::WindowsAndMessaging::*;

    thread_local! {
        static SCRIPT: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        static DONE: RefCell<bool> = const { RefCell::new(false) };
    }

    fn class(h: HWND) -> String {
        let mut b = [0u16; 128];
        let n = unsafe { GetClassNameW(h, &mut b) };
        String::from_utf16_lossy(&b[..n.max(0) as usize])
    }
    fn text(h: HWND) -> String {
        let mut b = [0u16; 260];
        let n = unsafe { GetWindowTextW(h, &mut b) };
        String::from_utf16_lossy(&b[..n.max(0) as usize])
    }
    fn descendants(h: HWND) -> Vec<HWND> {
        unsafe extern "system" fn f(c: HWND, l: LPARAM) -> BOOL {
            (*(l.0 as *mut Vec<HWND>)).push(c);
            TRUE
        }
        let mut v: Vec<HWND> = vec![];
        unsafe { let _ = EnumChildWindows(Some(h), Some(f), LPARAM(&mut v as *mut _ as isize)); }
        v
    }
    fn by_id(h: HWND, id: i32) -> Option<HWND> {
        descendants(h).into_iter().find(|&c| unsafe { GetDlgCtrlID(c) } == id)
    }
    fn is_file_dialog(h: HWND) -> bool {
        class(h) == "#32770" && descendants(h).iter().any(|&c| class(c) == "DUIViewWndClassName")
    }
    /// Open: Edit 0x47C (in a ComboBoxEx32 of the same id). Save: Edit 0x3E9.
    /// Folder: Edit 0x480.
    fn name_box(d: HWND) -> Option<HWND> {
        let all = descendants(d);
        for id in [0x47C, 0x3E9, 0x480] {
            if let Some(&e) = all.iter().find(|&&c| class(c) == "Edit" && unsafe { GetDlgCtrlID(c) } == id) { return Some(e); }
        }
        None
    }
    fn combo_items(t: HWND) -> (Vec<String>, isize) {
        unsafe {
            let n = SendMessageW(t, CB_GETCOUNT, None, None).0;
            let cur = SendMessageW(t, CB_GETCURSEL, None, None).0;
            let mut v = vec![];
            for i in 0..n.max(0) {
                let mut b = [0u16; 260];
                SendMessageW(t, CB_GETLBTEXT, Some(WPARAM(i as usize)), Some(LPARAM(b.as_mut_ptr() as isize)));
                v.push(String::from_utf16_lossy(&b[..b.iter().position(|&x| x == 0).unwrap_or(0)]));
            }
            (v, cur)
        }
    }

    fn pump(ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        unsafe {
            let mut m = MSG::default();
            while Instant::now() < end {
                while PeekMessageW(&mut m, None, 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&m);
                    DispatchMessageW(&m);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    fn info(d: HWND) {
        println!("INFO title={:?}", text(d));
        for c in descendants(d) {
            let id = unsafe { GetDlgCtrlID(c) };
            let vis = unsafe { IsWindowVisible(c).as_bool() };
            if vis { println!("INFO   child class={} id={:#x} text={:?}", class(c), id, text(c)); }
        }
        for c in descendants(d) {
            if class(c) != "ComboBox" || !unsafe { IsWindowVisible(c).as_bool() } { continue; }
            let (items, cur) = combo_items(c);
            println!("INFO   combo id={:#x} selected={cur} items={items:?}", unsafe { GetDlgCtrlID(c) });
        }
        for c in descendants(d) {
            if class(c) == "Button" && unsafe { IsWindowVisible(c).as_bool() } {
                let checked = unsafe { SendMessageW(c, BM_GETCHECK, None, None).0 };
                println!("INFO   button id={:#x} {:?} checked={checked}", unsafe { GetDlgCtrlID(c) }, text(c));
            }
        }
        println!("INFO   name box: {:?}", name_box(d).map(text));
    }

    unsafe extern "system" fn wndproc(h: HWND, m: u32, w: WPARAM, l: LPARAM) -> LRESULT { DefWindowProcW(h, m, w, l) }

    fn overlay(d: HWND) -> HWND {
        unsafe {
            let inst = GetModuleHandleW(None).unwrap();
            let cls = w!("TsukimiProbeOverlay");
            let wc = WNDCLASSW {
                lpfnWndProc: Some(wndproc),
                hInstance: inst.into(),
                lpszClassName: cls,
                hbrBackground: CreateSolidBrush(COLORREF(0x00F2E6FB)),
                ..Default::default()
            };
            RegisterClassW(&wc);
            let mut r = RECT::default();
            let _ = GetWindowRect(d, &mut r);
            let o = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, cls, w!("Tsukimi"),
                WS_POPUP | WS_VISIBLE, r.left, r.top, r.right - r.left, r.bottom - r.top,
                None, None, Some(inst.into()), None).unwrap();
            let _ = UpdateWindow(o);
            o
        }
    }

    fn shot(name: &str) {
        unsafe {
            let (w, h) = (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN));
            let sdc = GetDC(None);
            let mdc = CreateCompatibleDC(Some(sdc));
            let bmp = CreateCompatibleBitmap(sdc, w, h);
            let old = SelectObject(mdc, bmp.into());
            let _ = BitBlt(mdc, 0, 0, w, h, Some(sdc), 0, 0, SRCCOPY);
            let mut bi = BITMAPINFO::default();
            bi.bmiHeader = BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, ..Default::default() };
            let mut px = vec![0u8; (w * h * 4) as usize];
            GetDIBits(mdc, bmp, 0, h as u32, Some(px.as_mut_ptr() as _), &mut bi, DIB_RGB_COLORS);
            SelectObject(mdc, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mdc);
            ReleaseDC(None, sdc);
            let (ow, oh) = (w as usize / 2, h as usize / 2);
            let mut rgb = Vec::with_capacity(ow * oh * 3);
            for y in 0..oh { for x in 0..ow {
                let i = ((y * 2) * w as usize + x * 2) * 4;
                rgb.extend_from_slice(&[px[i + 2], px[i + 1], px[i]]);
            } }
            let mut out = vec![];
            {
                let mut e = png::Encoder::new(&mut out, ow as u32, oh as u32);
                e.set_color(png::ColorType::Rgb);
                e.write_header().unwrap().write_image_data(&rgb).unwrap();
            }
            for chunk in b64(&out).as_bytes().chunks(3000) {
                println!("SHOT {name} {}", std::str::from_utf8(chunk).unwrap());
            }
        }
    }
    fn b64(d: &[u8]) -> String {
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut s = String::new();
        for c in d.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for k in 0..4 { s.push(if k <= c.len() { T[(n >> (18 - 6 * k) & 63) as usize] as char } else { '=' }); }
        }
        s
    }

    fn run(d: HWND, seen: Instant) {
        if DONE.with(|x| x.replace(true)) { return; }
        println!("DIALOG found {:?} class={} after {} ms", text(d), class(d), seen.elapsed().as_millis());
        let steps = SCRIPT.with(|s| s.borrow().clone());
        let mut popup = HWND::default();
        for st in steps {
            let (k, arg) = st.split_once(':').unwrap_or((st.as_str(), ""));
            match k {
                "scan" => {}
                "info" => info(d),
                "overlay" => { overlay(d); println!("OVERLAY up {} ms after the dialog showed", seen.elapsed().as_millis()); }
                "shot" => shot(arg),
                "wait" => pump(arg.parse().unwrap()),
                "fill" => match name_box(d) {
                    Some(e) => unsafe {
                        let w = HSTRING::from(arg);
                        SendMessageW(e, WM_SETTEXT, None, Some(LPARAM(w.as_ptr() as isize)));
                        let mut b = [0u16; 520];
                        let n = SendMessageW(e, WM_GETTEXT, Some(WPARAM(b.len())), Some(LPARAM(b.as_mut_ptr() as isize))).0 as usize;
                        println!("FILL {arg:?} -> box now {:?}", String::from_utf16_lossy(&b[..n]));
                    },
                    None => println!("FILL no name box"),
                },
                // Types it as keys would: the Save dialog keeps its own copy
                // of the name and does not take WM_SETTEXT.
                "type" => match name_box(d) {
                    Some(e) => unsafe {
                        SendMessageW(e, 0x00B1 /* EM_SETSEL */, Some(WPARAM(0)), Some(LPARAM(-1)));
                        SendMessageW(e, WM_CLEAR, None, None);
                        for ch in arg.encode_utf16() { SendMessageW(e, WM_CHAR, Some(WPARAM(ch as usize)), Some(LPARAM(1))); }
                        println!("TYPE {arg:?}");
                    },
                    None => println!("TYPE no name box"),
                },
                "ok" | "cancel" => unsafe {
                    let id = if k == "ok" { 1 } else { 2 };
                    match by_id(d, id) {
                        Some(b) => { let _ = PostMessageW(Some(b), BM_CLICK, WPARAM(0), LPARAM(0)); println!("PRESS {k}"); }
                        None => println!("PRESS {k}: no button"),
                    }
                    pump(400);
                },
                "confirm" => unsafe {
                    popup = GetWindow(d, GW_ENABLEDPOPUP).unwrap_or_default();
                    if popup.is_invalid() || popup == d { println!("CONFIRM none"); } else { println!("CONFIRM class={} title={:?}", class(popup), text(popup)); }
                },
                "confirm-close" => unsafe { if !popup.is_invalid() { let _ = PostMessageW(Some(popup), WM_CLOSE, WPARAM(0), LPARAM(0)); pump(400); } },
                "die" => { println!("DIE"); std::process::exit(3); }
                x => println!("unknown step {x}"),
            }
        }
        println!("SCRIPT done");
        std::process::exit(0);
    }

    unsafe extern "system" fn on_show(_: HWINEVENTHOOK, _: u32, h: HWND, obj: i32, child: i32, _: u32, _: u32) {
        if obj != OBJID_WINDOW.0 || child != 0 || class(h) != "#32770" { return; }
        let seen = Instant::now();
        // The dialog's insides may come a moment after the frame.
        for _ in 0..40 {
            if is_file_dialog(h) { run(h, seen); return; }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    pub fn main() {
        let script = std::env::args().nth(1).unwrap_or_default();
        let steps: Vec<String> = script.split(';').filter(|s| !s.is_empty()).map(Into::into).collect();
        let scan = steps.first().is_some_and(|s| s == "scan");
        SCRIPT.with(|s| *s.borrow_mut() = steps);
        unsafe {
            if scan {
                unsafe extern "system" fn f(h: HWND, l: LPARAM) -> BOOL {
                    if IsWindowVisible(h).as_bool() && is_file_dialog(h) { *(l.0 as *mut HWND) = h; return FALSE; }
                    TRUE
                }
                let mut found = HWND::default();
                let _ = EnumWindows(Some(f), LPARAM(&mut found as *mut _ as isize));
                if !found.is_invalid() { run(found, Instant::now()); }
            }
            let _hook = SetWinEventHook(EVENT_OBJECT_SHOW, EVENT_OBJECT_SHOW, None, Some(on_show), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
            println!("WATCHING");
            let mut m = MSG::default();
            while GetMessageW(&mut m, None, 0, 0).as_bool() { DispatchMessageW(&m); }
        }
    }
}

#[cfg(windows)]
fn main() { imp::main() }
#[cfg(not(windows))]
fn main() {}
