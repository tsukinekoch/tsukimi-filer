//! Updating Tsukimi from GitHub Releases.
//!
//! There is no signing key: the check reads the public Releases API over
//! HTTPS, and the installer is downloaded over HTTPS from the same release
//! and compared with the size and SHA-256 that the API reports. Nothing
//! happens on its own: the UI shows a notice and the user presses it.
//!
//! The installed build (the NSIS installer leaves `uninstall.exe` next to
//! the app) can install the update and start again. The portable build only
//! points at the release page, because it may live anywhere (a USB stick, a
//! read-only folder) and has no installer to run.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const REPO: &str = "tsukinekoch/tsukimi-filer";
const API: &str = "https://api.github.com/repos/tsukinekoch/tsukimi-filer/releases?per_page=10";
const FEED: &str = "https://github.com/tsukinekoch/tsukimi-filer/releases.atom";
/// Several windows (and a resident app checking twice a day) share one
/// answer, so the API's hourly limit for anonymous callers is never near.
const CACHE_FOR: Duration = Duration::from_secs(30 * 60);
/// The answer kept on disk is reused by a new start for this long.
const KEEP_FOR: Duration = Duration::from_secs(60 * 60);

/// The release this build was made for, set by the release workflow.
/// Local builds have none and never offer updates.
pub fn current() -> Option<&'static str> {
    option_env!("TSUKIMI_RELEASE").map(str::trim).filter(|v| !v.is_empty())
}

#[derive(Clone, Serialize)]
pub struct Check {
    pub current: Option<String>,
    pub latest: Option<String>,
    /// A newer release exists than the one running.
    pub newer: bool,
    /// The installed build can install it; the portable one opens `page`.
    pub can_install: bool,
    pub page: String,
}

#[derive(Clone, Deserialize)]
struct Release {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<Asset>,
}

#[derive(Clone, Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
    size: u64,
    /// "sha256:<hex>"; GitHub fills it for assets uploaded since mid-2025.
    #[serde(default)]
    digest: Option<String>,
}

#[derive(Default)]
pub struct Updater {
    last: Mutex<Option<(Instant, Check, Option<Asset>)>>,
}

impl Updater {
    pub fn check(&self, force: bool) -> Result<Check, String> {
        if !force {
            if let Some((at, c, _)) = &*self.last.lock().unwrap() {
                if at.elapsed() < CACHE_FOR {
                    return Ok(c.clone());
                }
            }
        }
        let (check, asset) = match from_api(force) {
            Ok(found) => found,
            // The list page's feed is not the API and has no hourly limit;
            // it names the newest release but not its files, so the
            // portable way (open the page) is offered.
            Err(why) => match from_feed() {
                Ok(c) => (c, None),
                Err(_) => return Err(why),
            },
        };
        *self.last.lock().unwrap() = Some((Instant::now(), check.clone(), asset));
        Ok(check)
    }

    /// Download the installer and hand over to a helper that waits for
    /// Tsukimi to exit, installs quietly, and starts Tsukimi again. The
    /// caller exits the app when this returns Ok.
    pub fn install(&self) -> Result<(), String> {
        let asset = match &*self.last.lock().unwrap() {
            Some((_, c, Some(a))) if c.newer && c.can_install => a.clone(),
            _ => return Err("入れられる新しい版が見つかっていない".into()),
        };
        let dir = work_dir()?;
        let file = dir.join(safe_name(&asset.name));
        let _ = std::fs::remove_file(&file);
        let got = get(&asset.browser_download_url, &file, None).map_err(|e| e.say())?;
        if got.status != 200 {
            return Err(Failure::Http(got).say());
        }
        verify(&file, &asset)?;
        run_installer(&file)
    }
}

/// The Releases API. Without an account GitHub allows 60 requests an hour
/// for everyone behind the same address (a company, a school, a phone
/// network), and even "nothing changed" (304) counts, so a start soon
/// after the last answer reuses it instead of asking.
fn from_api(force: bool) -> Result<(Check, Option<Asset>), String> {
    let dir = work_dir()?;
    let (body, tag) = (dir.join("releases.json"), dir.join("releases.etag"));
    let age = std::fs::metadata(&body).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok());
    if force || age.is_none_or(|a| a > KEEP_FOR) {
        fetch_list(&body, &tag)?;
    }
    let text = std::fs::read_to_string(&body).map_err(|e| e.to_string())?;
    let releases: Vec<Release> = serde_json::from_str(&text).map_err(|_| {
        let _ = std::fs::remove_file(&body);
        "GitHub の返事を読めなかった".to_string()
    })?;
    Ok(decide(current(), &releases, installed()))
}

fn fetch_list(body: &Path, tag: &Path) -> Result<(), String> {
    let etag = std::fs::read_to_string(tag).ok().filter(|t| !t.is_empty() && body.is_file());
    let fresh = body.with_extension("part");
    let got = get(API, &fresh, etag.as_deref()).map_err(|e| e.say())?;
    match got.status {
        304 => {
            let _ = std::fs::File::options().append(true).open(body).and_then(|f| f.set_modified(std::time::SystemTime::now()));
        }
        200 => {
            std::fs::rename(&fresh, body).map_err(|e| e.to_string())?;
            let _ = std::fs::write(tag, got.etag.as_deref().unwrap_or(""));
        }
        _ => return Err(Failure::Http(got).say()),
    }
    let _ = std::fs::remove_file(&fresh);
    Ok(())
}

fn from_feed() -> Result<Check, String> {
    let file = work_dir()?.join("releases.atom");
    let got = get(FEED, &file, None).map_err(|e| e.say())?;
    if got.status != 200 {
        return Err(Failure::Http(got).say());
    }
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&file);
    let releases: Vec<Release> = feed_tags(&text)
        .into_iter()
        .map(|t| Release { html_url: format!("https://github.com/{REPO}/releases/tag/{t}"), tag_name: t, draft: false, assets: Vec::new() })
        .collect();
    if releases.is_empty() {
        return Err("GitHub の返事を読めなかった".into());
    }
    Ok(decide(current(), &releases, false).0)
}

/// Release tags named in the Atom feed of the releases page, newest first.
fn feed_tags(atom: &str) -> Vec<String> {
    atom.split("/releases/tag/")
        .skip(1)
        .filter_map(|s| s.split(['"', '<', '\'']).next())
        .filter(|t| !t.is_empty() && t.len() < 80)
        .map(str::to_owned)
        .fold(Vec::new(), |mut v, t| {
            if !v.contains(&t) {
                v.push(t);
            }
            v
        })
}

/// Pick the newest release and its installer.
fn decide(current: Option<&str>, releases: &[Release], installed: bool) -> (Check, Option<Asset>) {
    let newest = releases
        .iter()
        .filter(|r| !r.draft)
        .filter_map(|r| Version::parse(&r.tag_name).map(|v| (v, r)))
        .max_by(|a, b| a.0.cmp(&b.0));
    let page = format!("https://github.com/{REPO}/releases");
    let Some((v, r)) = newest else {
        return (Check { current: current.map(Into::into), latest: None, newer: false, can_install: false, page }, None);
    };
    let newer = current.and_then(Version::parse).is_some_and(|c| v > c);
    let asset = r.assets.iter().find(|a| a.name.to_ascii_lowercase().ends_with("-setup.exe")).cloned();
    let check = Check {
        current: current.map(Into::into),
        latest: Some(r.tag_name.trim_start_matches('v').to_owned()),
        newer,
        can_install: newer && installed && asset.is_some(),
        page: r.html_url.clone(),
    };
    (check, asset)
}

/// `0.1.0-alpha.3.1` style versions, compared the way SemVer orders them:
/// a release is newer than its pre-releases, and numeric parts compare as
/// numbers (alpha.10 > alpha.9).
#[derive(Debug, PartialEq, Eq)]
struct Version {
    core: [u64; 3],
    pre: Vec<Part>,
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Part {
    Num(u64),
    Text(String),
}

impl Version {
    fn parse(s: &str) -> Option<Version> {
        let s = s.trim().trim_start_matches('v');
        let s = s.split('+').next()?;
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (s, None),
        };
        let mut nums = core.split('.').map(|n| n.parse::<u64>().ok());
        let core = [nums.next()??, nums.next()??, nums.next()??];
        if nums.next().is_some() {
            return None;
        }
        let pre = pre
            .map(|p| {
                p.split('.')
                    .map(|x| x.parse().map(Part::Num).unwrap_or_else(|_| Part::Text(x.to_owned())))
                    .collect()
            })
            .unwrap_or_default();
        Some(Version { core, pre })
    }
}

impl Ord for Version {
    fn cmp(&self, o: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering::*;
        self.core.cmp(&o.core).then_with(|| match (self.pre.is_empty(), o.pre.is_empty()) {
            (true, true) => Equal,
            (true, false) => Greater,
            (false, true) => Less,
            (false, false) => self.pre.cmp(&o.pre),
        })
    }
}
impl PartialOrd for Version {
    fn partial_cmp(&self, o: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(o))
    }
}

pub fn installed() -> bool {
    cfg!(windows)
        && std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("uninstall.exe").is_file()))
            .unwrap_or(false)
}

fn work_dir() -> Result<PathBuf, String> {
    let d = std::env::temp_dir().join("tsukimi-update");
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

/// Asset names come from the API; keep only a plain file name.
fn safe_name(name: &str) -> String {
    let n: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || "._-".contains(*c)).collect();
    if n.is_empty() || n.starts_with('.') { "Tsukimi-setup.exe".into() } else { n }
}

fn verify(file: &Path, asset: &Asset) -> Result<(), String> {
    let bytes = std::fs::read(file).map_err(|e| e.to_string())?;
    if bytes.len() as u64 != asset.size {
        let _ = std::fs::remove_file(file);
        return Err("ダウンロードが途中で切れた".into());
    }
    if let Some(want) = asset.digest.as_deref().and_then(|d| d.strip_prefix("sha256:")) {
        use sha2::{Digest, Sha256};
        let got: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        if !got.eq_ignore_ascii_case(want) {
            let _ = std::fs::remove_file(file);
            return Err("ダウンロードした中身がリリースと一致しない".into());
        }
    }
    Ok(())
}

/// What came back from a request (the body is in the file).
struct Got {
    status: u32,
    etag: Option<String>,
    /// The hourly limit: requests left, and when it starts again (Unix seconds).
    remaining: Option<u64>,
    reset: Option<u64>,
}

/// Why a request failed, in words a person can act on.
enum Failure {
    Offline(u32),
    Timeout,
    #[cfg_attr(not(windows), allow(dead_code))]
    Clock(u32),
    Insecure(u32),
    Other(u32),
    Http(Got),
}

impl Failure {
    fn say(&self) -> String {
        match self {
            Failure::Offline(c) => format!("インターネットにつながらなかった（{c:#010X}）"),
            Failure::Timeout => "GitHub から返事がなかった".into(),
            Failure::Clock(c) => format!("PC の時計がずれていて、安全につなげなかった（{c:#010X}）"),
            Failure::Insecure(c) => format!("安全につなげなかった。会社や学校の通信の検査か、セキュリティソフトが間に入っているかも（{c:#010X}）"),
            Failure::Other(c) => format!("つながらなかった（{c:#010X}）"),
            Failure::Http(g) if g.status == 429 || (g.status == 403 && g.remaining == Some(0)) => {
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
                match g.reset.filter(|r| *r > now) {
                    Some(r) => format!("GitHub への確認が混み合っている。{} 分ほどで直る", (r - now).div_ceil(60)),
                    None => "GitHub への確認が混み合っている。しばらくして試して".into(),
                }
            }
            Failure::Http(g) if g.status == 407 => "プロキシのログインが要る（HTTP 407）".into(),
            Failure::Http(g) if g.status == 403 => "GitHub に断られた（HTTP 403）".into(),
            Failure::Http(g) => format!("GitHub がうまく答えなかった（HTTP {}）", g.status),
        }
    }
}

#[cfg(windows)]
fn get(url: &str, to: &Path, etag: Option<&str>) -> Result<Got, Failure> {
    // WinINet uses the Windows proxy settings and certificate store, so it
    // works behind the same company proxy as the browser does, and unlike
    // URLDownloadToFile it tells which HTTP status came back.
    use std::io::Write;
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::Networking::WinInet::*;
    struct Handle(*mut core::ffi::c_void);
    impl Drop for Handle {
        fn drop(&mut self) {
            unsafe {
                let _ = InternetCloseHandle(self.0);
            }
        }
    }
    let fail = || {
        let code = windows::core::Error::from_thread().code().0 as u32;
        match code & 0xFFFF {
            12007 | 12029 | 12030 | 12031 | 12005 | 12006 => Failure::Offline(code),
            12002 => Failure::Timeout,
            12037 => Failure::Clock(code),
            12038 | 12044 | 12045 | 12057 | 12169 | 12175 | 12179 => Failure::Insecure(code),
            _ => Failure::Other(code),
        }
    };
    let header = |req: *mut core::ffi::c_void, name: &str| -> Option<String> {
        let mut buf = vec![0u16; 512];
        let n: Vec<u16> = name.encode_utf16().collect();
        buf[..n.len()].copy_from_slice(&n);
        let mut size = (buf.len() * 2) as u32;
        unsafe { HttpQueryInfoW(req, HTTP_QUERY_CUSTOM, Some(buf.as_mut_ptr().cast()), &mut size, None) }.ok()?;
        Some(String::from_utf16_lossy(&buf[..size as usize / 2]).trim().to_owned())
    };
    unsafe {
        let net = Handle(InternetOpenW(&HSTRING::from("Tsukimi"), INTERNET_OPEN_TYPE_PRECONFIG.0, PCWSTR::null(), PCWSTR::null(), 0));
        if net.0.is_null() {
            return Err(fail());
        }
        for (opt, ms) in [(INTERNET_OPTION_CONNECT_TIMEOUT, 20_000u32), (INTERNET_OPTION_RECEIVE_TIMEOUT, 60_000)] {
            let _ = InternetSetOptionW(Some(net.0), opt, Some((&ms as *const u32).cast()), 4);
        }
        let mut headers = String::from("Accept: application/vnd.github+json, */*\r\n");
        if let Some(t) = etag {
            headers.push_str(&format!("If-None-Match: {t}\r\n"));
        }
        let headers: Vec<u16> = headers.encode_utf16().collect();
        let flags = INTERNET_FLAG_RELOAD | INTERNET_FLAG_NO_CACHE_WRITE | INTERNET_FLAG_SECURE;
        let req = Handle(InternetOpenUrlW(net.0, &HSTRING::from(url), Some(&headers), flags, None));
        if req.0.is_null() {
            return Err(fail());
        }
        let mut status = 0u32;
        let mut size = 4u32;
        let _ = HttpQueryInfoW(req.0, HTTP_QUERY_STATUS_CODE | HTTP_QUERY_FLAG_NUMBER, Some((&mut status as *mut u32).cast()), &mut size, None);
        let got = Got {
            status,
            etag: header(req.0, "ETag"),
            remaining: header(req.0, "x-ratelimit-remaining").and_then(|v| v.parse().ok()),
            reset: header(req.0, "x-ratelimit-reset").and_then(|v| v.parse().ok()),
        };
        if status != 200 {
            return Ok(got);
        }
        let mut out = std::fs::File::create(to).map_err(|_| Failure::Other(0))?;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let mut n = 0u32;
            if InternetReadFile(req.0, chunk.as_mut_ptr().cast(), chunk.len() as u32, &mut n).is_err() {
                return Err(fail());
            }
            if n == 0 {
                break;
            }
            out.write_all(&chunk[..n as usize]).map_err(|_| Failure::Other(0))?;
        }
        Ok(got)
    }
}

#[cfg(not(windows))]
fn get(url: &str, to: &Path, etag: Option<&str>) -> Result<Got, Failure> {
    let heads = to.with_extension("headers");
    let mut cmd = std::process::Command::new("curl");
    cmd.args(["-sSL", "--max-time", "120", "-H", "User-Agent: Tsukimi", "-w", "%{http_code}", "-D"]).arg(&heads).arg("-o").arg(to);
    if let Some(t) = etag {
        cmd.arg("-H").arg(format!("If-None-Match: {t}"));
    }
    let out = cmd.arg(url).output().map_err(|_| Failure::Other(0))?;
    let text = std::fs::read_to_string(&heads).unwrap_or_default();
    let _ = std::fs::remove_file(&heads);
    if !out.status.success() {
        let c = out.status.code().unwrap_or(0) as u32;
        return Err(match c {
            6 | 7 => Failure::Offline(c),
            28 => Failure::Timeout,
            35 | 51 | 60 => Failure::Insecure(c),
            _ => Failure::Other(c),
        });
    }
    let head = |name: &str| {
        text.lines().rev().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_owned())
        })
    };
    let status = String::from_utf8_lossy(&out.stdout).trim().parse().unwrap_or(0);
    Ok(Got { status, etag: head("etag"), remaining: head("x-ratelimit-remaining").and_then(|v| v.parse().ok()), reset: head("x-ratelimit-reset").and_then(|v| v.parse().ok()) })
}

#[cfg(windows)]
fn run_installer(setup: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let q = |p: &Path| p.to_string_lossy().replace('\'', "''");
    // Wait for this Tsukimi to exit, install quietly, then start it again
    // unless the installer already did. Tauri's NSIS installer: /S silent,
    // /UPDATE keeps the existing install as it is, /NS adds no desktop
    // shortcut (silent mode would), /R starts the app when done.
    let script = format!(
        "$ErrorActionPreference='SilentlyContinue'; Wait-Process -Id {pid} -Timeout 60; \
         Start-Process -FilePath '{setup}' -ArgumentList '/S','/UPDATE','/NS','/R' -Wait; \
         Start-Sleep -Seconds 2; \
         if (-not (Get-Process -Name '{name}')) {{ Start-Process -FilePath '{exe}' }}",
        pid = std::process::id(),
        setup = q(setup),
        name = exe.file_stem().map(|s| s.to_string_lossy().replace('\'', "''")).unwrap_or_default(),
        exe = q(&exe),
    );
    std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("インストーラーを起動できなかった: {e}"))
}

#[cfg(not(windows))]
fn run_installer(_setup: &Path) -> Result<(), String> {
    Err("この OS では更新を入れられない".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(s: &str) -> Version {
        Version::parse(s).unwrap()
    }

    #[test]
    fn versions_order_like_semver() {
        assert!(v("0.1.0-alpha.3.1") > v("0.1.0-alpha.3"));
        assert!(v("0.1.0-alpha.4") > v("0.1.0-alpha.3.1"));
        assert!(v("0.1.0-alpha.10") > v("0.1.0-alpha.9"));
        assert!(v("0.1.0-beta.1") > v("0.1.0-alpha.9"));
        assert!(v("0.1.0") > v("0.1.0-beta.1"));
        assert!(v("v0.2.0-alpha.1") > v("0.1.5"));
        assert_eq!(v("v0.1.0-alpha.3"), v("0.1.0-alpha.3"));
        assert!(Version::parse("latest").is_none());
        assert!(Version::parse("1.2").is_none());
    }

    fn rel(tag: &str, draft: bool, setup: bool) -> Release {
        let mut assets = vec![Asset { name: format!("Tsukimi-{tag}-windows-portable.zip"), browser_download_url: "u".into(), size: 1, digest: None }];
        if setup {
            assets.push(Asset { name: "Tsukimi_0.1.0_x64-setup.exe".into(), browser_download_url: "s".into(), size: 2, digest: None });
        }
        Release { tag_name: tag.into(), html_url: format!("page/{tag}"), draft, assets }
    }

    #[test]
    fn picks_the_newest_release_not_the_first() {
        let list = [rel("v0.1.0-alpha.3.1", false, true), rel("v0.1.0-alpha.5", true, true), rel("v0.1.0-alpha.4", false, true), rel("junk", false, true)];
        let (c, a) = decide(Some("0.1.0-alpha.3.1"), &list, true);
        assert_eq!(c.latest.as_deref(), Some("0.1.0-alpha.4"));
        assert!(c.newer && c.can_install);
        assert_eq!(c.page, "page/v0.1.0-alpha.4");
        assert_eq!(a.unwrap().browser_download_url, "s");
    }

    #[test]
    fn portable_builds_and_local_builds_never_install() {
        let list = [rel("v0.1.0-alpha.4", false, true)];
        let (c, _) = decide(Some("0.1.0-alpha.3"), &list, false);
        assert!(c.newer && !c.can_install);
        let (c, _) = decide(None, &list, true);
        assert!(!c.newer && !c.can_install);
        let (c, _) = decide(Some("0.1.0-alpha.4"), &list, true);
        assert!(!c.newer);
        let (c, _) = decide(Some("0.1.0-alpha.3"), &[rel("v0.1.0-alpha.4", false, false)], true);
        assert!(c.newer && !c.can_install);
    }

    #[test]
    fn feed_names_each_release_once_newest_first() {
        let atom = r#"<entry><id>tag:github.com,2008:Repository/1/v0.1.0-alpha.13</id><link rel="alternate" href="https://github.com/a/b/releases/tag/v0.1.0-alpha.13"/><title>Tsukimi v0.1.0-alpha.13</title></entry>
<entry><link rel="alternate" href="https://github.com/a/b/releases/tag/v0.1.0-alpha.12"/></entry>"#;
        assert_eq!(feed_tags(atom), ["v0.1.0-alpha.13", "v0.1.0-alpha.12"]);
        let list: Vec<Release> = feed_tags(atom).into_iter().map(|t| rel(&t, false, false)).collect();
        let (c, _) = decide(Some("0.1.0-alpha.12"), &list, false);
        assert!(c.newer && !c.can_install);
    }

    /// Asks the real GitHub: `cargo test -p tsukimi-app live_check -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn live_check() {
        let dir = work_dir().unwrap();
        let f = dir.join("live.json");
        let a = get(API, &f, None).ok().unwrap();
        println!("first: {} left {:?} etag {:?}", a.status, a.remaining, a.etag);
        let b = get(API, &f, a.etag.as_deref()).ok().unwrap();
        println!("with etag: {} left {:?}", b.status, b.remaining);
        let c = get(API, &f, None).ok().unwrap();
        println!("again: {} left {:?}", c.status, c.remaining);
        let api = from_api(true).unwrap();
        println!("api: latest {:?} setup {:?}", api.0.latest, api.1.map(|x| x.name));
        println!("feed: latest {:?}", from_feed().unwrap().latest);
        println!("api again (kept answer): {:?}", from_api(false).map(|x| x.0.latest));
        for (url, what) in [("https://no-such-host.invalid/", "offline"), ("https://expired.badssl.com/", "clock"), ("https://self-signed.badssl.com/", "insecure")] {
            println!("{what}: {}", get(url, &f, None).err().map(|e| e.say()).unwrap_or_default());
        }
        for st in [403u32, 404, 407, 429] {
            let g = get(&format!("https://httpbin.org/status/{st}"), &f, None).ok().unwrap();
            println!("{st}: {}", Failure::Http(g).say());
        }
        let limited = Got { status: 403, etag: None, remaining: Some(0), reset: Some(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + 1500) };
        println!("limit: {}", Failure::Http(limited).say());
    }

    #[test]
    fn asset_names_stay_plain() {
        assert_eq!(safe_name("Tsukimi_0.1.0_x64-setup.exe"), "Tsukimi_0.1.0_x64-setup.exe");
        assert_eq!(safe_name("..\\..\\evil.exe"), "Tsukimi-setup.exe");
        assert_eq!(safe_name("a/b c.exe"), "abc.exe");
    }
}
