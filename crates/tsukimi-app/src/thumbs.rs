//! Thumbnails from the Windows shell (the same ones Explorer shows: videos,
//! PDFs, Office files, images…), served to the UI through the `thumb`
//! protocol: `convertFileSrc(path, "thumb") + "?s=256"`.
//!
//! Work happens on a few worker threads. The newest request is served
//! first, so scrolling quickly does not leave the visible tiles waiting
//! behind tiles that are already gone.

use tauri::http::{Request, Response, StatusCode};
use tauri::UriSchemeResponder;

pub fn handle(request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let uri = request.uri();
    let raw = uri.path().trim_start_matches('/');
    let path = percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned();
    let size = uri
        .query()
        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("s=")))
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(256)
        .clamp(16, 1024);
    imp::queue(path, size, responder);
}

fn not_found() -> Response<Vec<u8>> {
    // The page fetches thumbnails (to keep them): it is another origin.
    Response::builder().status(StatusCode::NOT_FOUND).header("Access-Control-Allow-Origin", "*").body(Vec::new()).unwrap()
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn queue(_path: String, _size: i32, responder: UriSchemeResponder) {
        responder.respond(not_found());
    }
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::sync::{Condvar, Mutex, OnceLock};

    const WORKERS: usize = 3;
    const MAX_WAITING: usize = 300;

    struct Job {
        path: String,
        size: i32,
        responder: UriSchemeResponder,
    }

    struct Queue {
        jobs: Mutex<Vec<Job>>,
        ready: Condvar,
    }

    fn queue_ref() -> &'static Queue {
        static Q: OnceLock<&'static Queue> = OnceLock::new();
        Q.get_or_init(|| {
            let q: &'static Queue = Box::leak(Box::new(Queue { jobs: Mutex::new(Vec::new()), ready: Condvar::new() }));
            for i in 0..WORKERS {
                std::thread::Builder::new()
                    .name(format!("thumbs-{i}"))
                    .spawn(move || worker(q))
                    .expect("spawn thumbnail worker");
            }
            q
        })
    }

    pub fn queue(path: String, size: i32, responder: UriSchemeResponder) {
        let q = queue_ref();
        let mut jobs = q.jobs.lock().unwrap();
        if jobs.len() >= MAX_WAITING {
            // The oldest requests are for tiles long scrolled away.
            let old = jobs.remove(0);
            old.responder.respond(Response::builder().status(StatusCode::SERVICE_UNAVAILABLE).header("Access-Control-Allow-Origin", "*").body(Vec::new()).unwrap());
        }
        jobs.push(Job { path, size, responder });
        q.ready.notify_one();
    }

    fn worker(q: &'static Queue) {
        unsafe {
            let _ = windows::Win32::System::Com::CoInitializeEx(None, windows::Win32::System::Com::COINIT_APARTMENTTHREADED);
        }
        loop {
            let job = {
                let mut jobs = q.jobs.lock().unwrap();
                loop {
                    if let Some(j) = jobs.pop() {
                        break j;
                    }
                    jobs = q.ready.wait(jobs).unwrap();
                }
            };
            let resp = match thumbnail_png(&job.path, job.size) {
                Some(png) => Response::builder()
                    .header("Access-Control-Allow-Origin", "*")
                    .header("Content-Type", "image/png")
                    .header("Cache-Control", "max-age=300")
                    .body(png)
                    .unwrap(),
                None => not_found(),
            };
            job.responder.respond(resp);
        }
    }

    fn thumbnail_png(path: &str, size: i32) -> Option<Vec<u8>> {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::SIZE;
        use windows::Win32::Graphics::Gdi::{
            DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
            DIB_RGB_COLORS, HGDIOBJ,
        };
        use windows::Win32::UI::Shell::{
            IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_THUMBNAILONLY,
        };

        let wide: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        unsafe {
            let factory: IShellItemImageFactory = SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None).ok()?;
            let hbmp = factory
                .GetImage(SIZE { cx: size, cy: size }, SIIGBF_THUMBNAILONLY | SIIGBF_BIGGERSIZEOK)
                .ok()?;
            let obj = HGDIOBJ(hbmp.0);
            let mut bm = BITMAP::default();
            let ok = GetObjectW(obj, std::mem::size_of::<BITMAP>() as i32, Some(&mut bm as *mut _ as *mut _)) != 0;
            let (w, h) = (bm.bmWidth, bm.bmHeight);
            let mut pixels = vec![0u8; (w.max(0) * h.max(0) * 4) as usize];
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h, // top-down rows
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let dc = GetDC(None);
            let lines = if ok && w > 0 && h > 0 {
                GetDIBits(dc, hbmp, 0, h as u32, Some(pixels.as_mut_ptr() as *mut _), &mut info, DIB_RGB_COLORS)
            } else {
                0
            };
            ReleaseDC(None, dc);
            let _ = DeleteObject(obj);
            if lines == 0 {
                return None;
            }
            // BGRA -> RGBA. Many thumbnails carry no alpha at all (all 0):
            // those are opaque.
            let opaque = pixels.as_chunks::<4>().0.iter().all(|p| p[3] == 0);
            for p in pixels.as_chunks_mut::<4>().0 {
                p.swap(0, 2);
                if opaque {
                    p[3] = 255;
                } else if p[3] != 0 && p[3] != 255 {
                    // Shell bitmaps are premultiplied.
                    let a = p[3] as u32;
                    for c in &mut p[..3] {
                        *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
                    }
                }
            }
            encode_png(&pixels, w as u32, h as u32)
        }
    }

    fn encode_png(rgba: &[u8], w: u32, h: u32) -> Option<Vec<u8>> {
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, w, h);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.set_compression(png::Compression::Fast);
            let mut writer = enc.write_header().ok()?;
            writer.write_image_data(rgba).ok()?;
        }
        Some(out)
    }
}
