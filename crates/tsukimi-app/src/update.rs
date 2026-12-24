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
const API: &str = "https://api.github.com/repos/tsukinekoch/tsukimi-filer/releases?per_page=20";
/// Several windows (and a resident app checking twice a day) share one
/// answer, so the API's hourly limit for anonymous callers is never near.
const CACHE_FOR: Duration = Duration::from_secs(30 * 60);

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
        let tmp = work_dir()?.join("releases.json");
        fetch(API, &tmp, true)?;
        let text = std::fs::read_to_string(&tmp).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(&tmp);
        let releases: Vec<Release> = serde_json::from_str(&text).map_err(|e| format!("返事を読めなかった: {e}"))?;
        let (check, asset) = decide(current(), &releases, installed());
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
        fetch(&asset.browser_download_url, &file, false)?;
        verify(&file, &asset)?;
        run_installer(&file)
    }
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

#[cfg(windows)]
fn fetch(url: &str, to: &Path, fresh: bool) -> Result<(), String> {
    // URLMon uses the Windows proxy settings and certificate store, so it
    // works behind the same company proxy as the browser does.
    use windows::core::HSTRING;
    use windows::Win32::Networking::WinInet::DeleteUrlCacheEntryW;
    use windows::Win32::System::Com::Urlmon::URLDownloadToFileW;
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    let u = HSTRING::from(url);
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        if fresh {
            let _ = DeleteUrlCacheEntryW(&u);
        }
        URLDownloadToFileW(None, &u, &HSTRING::from(to.as_os_str()), 0, None)
            .map_err(|e| format!("つながらなかった: {e}"))
    }
}

#[cfg(not(windows))]
fn fetch(url: &str, to: &Path, _fresh: bool) -> Result<(), String> {
    let out = std::process::Command::new("curl")
        .args(["-fsSL", "--max-time", "120", "-H", "User-Agent: Tsukimi", "-o"])
        .arg(to)
        .arg(url)
        .output()
        .map_err(|e| format!("つながらなかった: {e}"))?;
    if out.status.success() { Ok(()) } else { Err(format!("つながらなかった: {}", String::from_utf8_lossy(&out.stderr).trim())) }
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
    fn asset_names_stay_plain() {
        assert_eq!(safe_name("Tsukimi_0.1.0_x64-setup.exe"), "Tsukimi_0.1.0_x64-setup.exe");
        assert_eq!(safe_name("..\\..\\evil.exe"), "Tsukimi-setup.exe");
        assert_eq!(safe_name("a/b c.exe"), "abc.exe");
    }
}
