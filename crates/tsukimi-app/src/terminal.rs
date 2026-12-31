//! "Open a terminal here": Windows Terminal when it is installed, otherwise
//! PowerShell, started in a folder.
//!
//! The folder never goes into a command line. It is the new process's
//! working directory, and Windows Terminal is told `-d .` (the folder it
//! was started in), so names with spaces, `&`, `;`, quotes, `$` or `%` are
//! never read as commands or as Terminal's own `;` separators.

use std::io;
use std::path::Path;
use std::process::Command;

pub fn open(dir: &Path) -> Result<(), String> {
    match std::fs::metadata(dir) {
        Ok(m) if m.is_dir() => {}
        _ => return Err("フォルダが見つからない".into()),
    }
    spawn(dir).map_err(|e| format!("ターミナルを開けなかった: {e}"))
}

#[cfg(windows)]
fn spawn(dir: &Path) -> io::Result<()> {
    // Windows PowerShell 5.1 does not start in a folder whose name has
    // [ or ] (it reads them as a wildcard and falls back to its own
    // folder), and Terminal's default profile is often that PowerShell.
    let wildcard = dir.to_string_lossy().contains(['[', ']']);
    if !wildcard {
        match Command::new("wt.exe").args(["-d", "."]).current_dir(dir).spawn() {
            Ok(_) => return Ok(()),
            // Not installed (no wt.exe on PATH, or its app alias is off).
            Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
            Err(_) => {}
        }
    }
    powershell(dir, &["-NoExit"], "").map(|_| ())
}

/// PowerShell in `dir`. The folder reaches it only through an environment
/// variable read with -LiteralPath, never as text in its command.
#[cfg(windows)]
fn powershell(dir: &Path, flags: &[&str], then: &str) -> io::Result<std::process::Child> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    let script = format!("Set-Location -LiteralPath $env:TSUKIMI_HERE; Remove-Item Env:TSUKIMI_HERE{then}");
    Command::new("powershell.exe")
        .args(flags)
        .args(["-Command", &script])
        .env("TSUKIMI_HERE", dir)
        .current_dir(dir)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
}

#[cfg(not(windows))]
fn spawn(dir: &Path) -> io::Result<()> {
    // Development on Linux: the desktop's terminal, if there is one.
    Command::new("x-terminal-emulator").current_dir(dir).spawn().map(|_| ())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// PowerShell starts in the folder, whatever its name, and the name
    /// runs nothing.
    #[test]
    fn powershell_starts_in_odd_folders() {
        // The long form of the temp folder (it can come as RUNNER~1).
        let tmp = dunce::canonicalize(std::env::temp_dir()).unwrap();
        let base = tmp.join("tsukimi-term");
        let _ = std::fs::remove_dir_all(&base);
        let names = ["a b", "x & mkdir HACKED", "semi; mkdir HACKED", "it's", "$(mkdir HACKED)", "`mkdir HACKED`", "%PATH%", "月見 フォルダ", "[br]", "a[1]b"];
        for n in names {
            let dir = base.join(n);
            std::fs::create_dir_all(&dir).unwrap();
            check(&dir, &dir);
        }
        // A network path: the same folder through the C$ share.
        let local = base.join("a b");
        let s = local.to_string_lossy();
        let unc = format!(r"\\localhost\{}${}", &s[..1], &s[2..]);
        check(Path::new(&unc), Path::new(&unc));
        assert!(!base.join("HACKED").exists() && !tmp.join("HACKED").exists() && !std::env::current_dir().unwrap().join("HACKED").exists());
    }

    fn check(dir: &Path, want: &Path) {
        let out = std::env::temp_dir().join("tsukimi-term-pwd.txt");
        let _ = std::fs::remove_file(&out);
        // The test's own script: where am I. The folder is only the working directory.
        std::env::set_var("TSUKIMI_TERM_OUT", &out);
        let mut child = powershell(dir, &["-NoProfile", "-NonInteractive"], "; Set-Content -LiteralPath $env:TSUKIMI_TERM_OUT -Value (Get-Location).ProviderPath -Encoding utf8").unwrap();
        assert!(child.wait().unwrap().success());
        let got = std::fs::read_to_string(&out).unwrap();
        let got = got.trim_start_matches('\u{feff}').trim();
        println!("{} -> {got}", dir.display());
        assert_eq!(got.to_lowercase(), want.to_string_lossy().to_lowercase());
    }
}
