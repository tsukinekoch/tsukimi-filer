//! What Windows' download parts answer for the failures an update check can meet.
use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Networking::WinInet::*;
use windows::Win32::System::Com::Urlmon::URLDownloadToFileW;
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};

fn urlmon(url: &str) {
    let to = std::env::temp_dir().join("probe.bin");
    let _ = std::fs::remove_file(&to);
    let r = unsafe { DeleteUrlCacheEntryW(&HSTRING::from(url)).ok(); URLDownloadToFileW(None, &HSTRING::from(url), &HSTRING::from(to.as_os_str()), 0, None) };
    let len = std::fs::metadata(&to).map(|m| m.len()).unwrap_or(0);
    match r { Ok(()) => println!("  urlmon: ok {len} bytes"), Err(e) => println!("  urlmon: {:#010X} {}", e.code().0 as u32, e.message()) }
}

fn header(req: *mut core::ffi::c_void, name: &str) -> String {
    let mut buf = vec![0u16; 512];
    let n: Vec<u16> = name.encode_utf16().collect();
    buf[..n.len()].copy_from_slice(&n);
    let mut size = (buf.len() * 2) as u32;
    let ok = unsafe { HttpQueryInfoW(req, HTTP_QUERY_CUSTOM, Some(buf.as_mut_ptr().cast()), &mut size, None) };
    if ok.is_err() { return "-".into(); }
    String::from_utf16_lossy(&buf[..size as usize / 2])
}

fn wininet(url: &str) {
    unsafe {
        let net = InternetOpenW(&HSTRING::from("Tsukimi"), INTERNET_OPEN_TYPE_PRECONFIG.0, PCWSTR::null(), PCWSTR::null(), 0);
        let req = InternetOpenUrlW(net, &HSTRING::from(url), None, INTERNET_FLAG_RELOAD | INTERNET_FLAG_NO_CACHE_WRITE | INTERNET_FLAG_SECURE, None);
        if req.is_null() {
            let e = windows::core::Error::from_thread();
            println!("  wininet: open failed {:#010X} {}", e.code().0 as u32, e.message());
        } else {
            let mut code = 0u32; let mut size = 4u32;
            let _ = HttpQueryInfoW(req, HTTP_QUERY_STATUS_CODE | HTTP_QUERY_FLAG_NUMBER, Some((&mut code as *mut u32).cast()), &mut size, None);
            let mut body = Vec::new(); let mut chunk = [0u8; 8192];
            loop { let mut got = 0u32; if InternetReadFile(req, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut got).is_err() || got == 0 { break } body.extend_from_slice(&chunk[..got as usize]); }
            println!("  wininet: status {code}, {} bytes, ratelimit-remaining {}, retry-after {}", body.len(), header(req, "x-ratelimit-remaining"), header(req, "retry-after"));
            if url.ends_with(".atom") {
                let t = String::from_utf8_lossy(&body);
                let titles: Vec<&str> = t.split("<title>").skip(1).take(4).map(|s| s.split('<').next().unwrap_or("")).collect();
                let ids: Vec<&str> = t.split("/releases/tag/").skip(1).take(3).map(|s| s.split('"').next().unwrap_or("")).collect();
                println!("  atom titles {titles:?} tags {ids:?}");
            }
            let _ = InternetCloseHandle(req);
        }
        let _ = InternetCloseHandle(net);
    }
}

fn main() {
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
    for url in [
        "https://api.github.com/repos/tsukinekoch/tsukimi-filer/releases?per_page=1",
        "https://github.com/tsukinekoch/tsukimi-filer/releases.atom",
        "https://httpbin.org/status/403",
        "https://httpbin.org/status/404",
        "https://httpbin.org/status/429",
        "https://httpbin.org/status/500",
        "https://httpbin.org/status/407",
        "https://expired.badssl.com/",
        "https://self-signed.badssl.com/",
        "https://wrong.host.badssl.com/",
        "https://no-such-host.invalid/",
        "https://github.com/tsukinekoch/tsukimi-filer/releases/download/v0.0.0/none.exe",
    ] {
        println!("{url}");
        urlmon(url);
        wininet(url);
    }
}
