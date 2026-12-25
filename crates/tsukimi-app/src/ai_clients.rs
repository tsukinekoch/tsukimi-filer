//! AI apps on this PC that can use Tsukimi through MCP: where each keeps
//! its settings, and whether Tsukimi is already in them.

use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Serialize)]
pub struct AiClient {
    pub id: &'static str,
    /// The app itself, or its settings, was found.
    pub found: bool,
    /// The app itself was found (on PATH or where its installer puts it).
    /// `found && !app` means only settings are left, usually after it was
    /// uninstalled (or it lives somewhere Tsukimi does not look).
    pub app: bool,
    /// Tsukimi is already listed in its MCP settings.
    pub connected: bool,
    /// The file Tsukimi writes to when connecting.
    pub config: String,
}

fn appdata(home: &Path) -> PathBuf {
    std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Roaming"))
}

fn local(home: &Path) -> PathBuf {
    std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Local"))
}

/// The Microsoft Store (MSIX) Claude keeps its files in its package folder
/// (package name from claude.com's data-storage page; the Roaming\Claude
/// part from reports of the Store app reading its config there).
fn claude_store(home: &Path) -> PathBuf {
    local(home).join("Packages").join("Claude_pzs8sxrjxfjjc")
}

/// (id, settings folder, MCP settings file, command names on PATH, install
/// places). Only these places are looked at; the PC is never searched.
type Known = (&'static str, PathBuf, PathBuf, &'static [&'static str], Vec<PathBuf>);
fn known(home: &Path) -> Vec<Known> {
    let store = claude_store(home);
    let desktop_cfg = if store.exists() {
        store.join("LocalCache").join("Roaming").join("Claude")
    } else {
        appdata(home).join("Claude")
    };
    vec![
        ("claude-code", home.join(".claude"), home.join(".claude.json"), &["claude"], vec![home.join(".local").join("bin").join("claude.exe")]),
        (
            "claude-desktop",
            desktop_cfg.clone(),
            desktop_cfg.join("claude_desktop_config.json"),
            &[],
            vec![local(home).join("AnthropicClaude").join("claude.exe"), store.clone()],
        ),
        ("codex", home.join(".codex"), home.join(".codex").join("config.toml"), &["codex"], vec![]),
        ("gemini", home.join(".gemini"), home.join(".gemini").join("settings.json"), &["gemini"], vec![]),
        ("cursor", home.join(".cursor"), home.join(".cursor").join("mcp.json"), &["cursor"], vec![local(home).join("Programs").join("cursor").join("Cursor.exe")]),
        ("copilot", home.join(".copilot"), home.join(".copilot").join("mcp-config.json"), &["copilot"], vec![]),
    ]
}

/// Whether `name` is a command on PATH (with PATHEXT on Windows).
fn on_path(name: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else { return false };
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into()).split(';').map(|e| e.to_ascii_lowercase()).collect()
    } else {
        vec![String::new()]
    };
    std::env::split_paths(&path).any(|dir| exts.iter().any(|e| dir.join(format!("{name}{e}")).is_file()))
}

pub fn list(home: &Path) -> Vec<AiClient> {
    known(home)
        .into_iter()
        .map(|(id, dir, config, cmds, places)| {
            let text = std::fs::read_to_string(&config).unwrap_or_default();
            let app = cmds.iter().any(|c| on_path(c)) || places.iter().any(|p| p.exists());
            AiClient {
                id,
                found: app || dir.exists() || config.exists(),
                app,
                // The server is registered under the name "tsukimi".
                connected: text.contains("\"tsukimi\"") || text.contains("[mcp_servers.tsukimi]"),
                config: config.display().to_string(),
            }
        })
        .collect()
}

// ---- connecting -----------------------------------------------------------
//
// Tsukimi only ever adds or removes its own entry ("tsukimi"). Before the
// first change to a file, the file as it was is kept next to it as
// `<name>.before-tsukimi`. A file that cannot be read as its format is left
// alone and the press fails with the reason.

use serde_json::{json, Map, Value};

/// The server Tsukimi registers, as each app writes it.
fn entry(id: &str, mcp: &Path) -> Value {
    let args = json!(["--agent", id]);
    let cmd = mcp.display().to_string();
    match id {
        "copilot" => json!({ "type": "stdio", "command": cmd, "args": args, "tools": ["*"] }),
        _ => json!({ "command": cmd, "args": args }),
    }
}

fn config_of(home: &Path, id: &str) -> Result<PathBuf, String> {
    known(home).into_iter().find(|k| k.0 == id).map(|k| k.2).ok_or_else(|| format!("unknown AI app: {id}"))
}

fn backup_once(path: &Path) -> Result<(), String> {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".before-tsukimi");
    let b = path.with_file_name(name);
    if path.exists() && !b.exists() {
        std::fs::copy(path, &b).map_err(|e| format!("{}: {e}", b.display()))?;
    }
    Ok(())
}

/// Write through a temporary file, so a crash never leaves half a file.
fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    backup_once(path)?;
    let tmp = path.with_extension("tsukimi-tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("{}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

fn read_json(path: &Path) -> Result<Value, String> {
    match std::fs::read_to_string(path) {
        Ok(t) if t.trim_start_matches('\u{feff}').trim().is_empty() => Ok(json!({})),
        Ok(t) => serde_json::from_str(t.trim_start_matches('\u{feff}'))
            .map_err(|e| format!("{} could not be read as JSON ({e}); it was left as it is", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

fn obj<'a>(v: &'a mut Value, key: &str) -> Result<&'a mut Map<String, Value>, String> {
    let m = v.as_object_mut().ok_or("the settings file is not a JSON object")?;
    m.entry(key).or_insert_with(|| json!({})).as_object_mut().ok_or_else(|| format!("\"{key}\" is not an object"))
}

fn toml_block(id: &str, mcp: &Path) -> String {
    // A literal string: backslashes in Windows paths stay as they are.
    format!("[mcp_servers.tsukimi]\ncommand = '{}'\nargs = [\"--agent\", \"{id}\"]\n", mcp.display())
}

/// The text without Tsukimi's `[mcp_servers.tsukimi]` table (and its
/// sub-tables).
fn toml_without(text: &str) -> String {
    let mut out = String::new();
    let mut skip = false;
    for line in text.split_inclusive('\n') {
        let t = line.trim();
        if t.starts_with('[') {
            skip = t == "[mcp_servers.tsukimi]" || t.starts_with("[mcp_servers.tsukimi.");
        }
        if !skip {
            out.push_str(line);
        }
    }
    out
}

/// Add (or, with `on` false, remove) Tsukimi in one AI app's settings.
pub fn set_connected(home: &Path, id: &str, mcp: &Path, on: bool) -> Result<(), String> {
    let path = config_of(home, id)?;
    if on && !mcp.exists() {
        return Err(format!("{} was not found next to Tsukimi", mcp.display()));
    }
    if id == "codex" {
        let text = match std::fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(format!("{}: {e}", path.display())),
        };
        let mut out = toml_without(&text);
        if on {
            if !out.is_empty() && !out.ends_with('\n') {
                out.push('\n');
            }
            if !out.is_empty() {
                out.push('\n');
            }
            out.push_str(&toml_block(id, mcp));
        }
        return if out == text { Ok(()) } else { write_atomic(&path, &out) };
    }
    let mut v = read_json(&path)?;
    let servers = obj(&mut v, "mcpServers")?;
    let changed = if on {
        servers.insert("tsukimi".into(), entry(id, mcp)) != Some(entry(id, mcp))
    } else {
        servers.remove("tsukimi").is_some()
    };
    if !changed {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n";
    write_atomic(&path, &text)
}

// ---- "only through Tsukimi" in a work folder ---------------------------
//
// Each app reads a settings file in the folder it was started in. There
// Tsukimi switches off the app's own file and command tools, so in that
// folder every change goes through Tsukimi (and into the history).
// Elsewhere the app works as usual.

const CLAUDE_DENY: [&str; 9] = ["Bash", "PowerShell", "Edit", "MultiEdit", "Write", "NotebookEdit", "Read", "Glob", "Grep"];
const GEMINI_EXCLUDE: [&str; 8] =
    ["run_shell_command", "write_file", "replace", "read_file", "read_many_files", "glob", "search_file_content", "list_directory"];
const CODEX_MARK: &str = "# Added by Tsukimi: in this folder, changes go through Tsukimi.";

fn add_strings(arr: &mut Value, items: &[&str], on: bool) -> Result<(), String> {
    let a = arr.as_array_mut().ok_or("the list in the settings file is not a list")?;
    for it in items {
        let has = a.iter().position(|x| x.as_str() == Some(it));
        match (on, has) {
            (true, None) => a.push(json!(it)),
            (false, Some(i)) => {
                a.remove(i);
            }
            _ => {}
        }
    }
    Ok(())
}

/// Switch an app's own tools off (or back on) inside `folder`.
pub fn set_only(id: &str, folder: &Path, on: bool) -> Result<(), String> {
    if on {
        std::fs::create_dir_all(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    }
    match id {
        "claude-code" | "gemini" => {
            let (path, outer, inner, items): (PathBuf, &str, &str, &[&str]) = if id == "gemini" {
                (folder.join(".gemini").join("settings.json"), "tools", "exclude", &GEMINI_EXCLUDE)
            } else {
                (folder.join(".claude").join("settings.json"), "permissions", "deny", &CLAUDE_DENY)
            };
            if !on && !path.exists() {
                return Ok(());
            }
            let mut v = read_json(&path)?;
            let o = obj(&mut v, outer)?;
            let list = o.entry(inner).or_insert_with(|| json!([]));
            add_strings(list, items, on)?;
            write_atomic(&path, &(serde_json::to_string_pretty(&v).map_err(|e| e.to_string())? + "\n"))
        }
        "codex" => {
            let path = folder.join(".codex").join("config.toml");
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            // Ours is a block at the very top, marked, so it can be taken
            // out exactly.
            let block = format!("{CODEX_MARK}\nsandbox_mode = \"read-only\"\n\n[features]\nshell_tool = false\n{CODEX_MARK}\n\n");
            let rest = match (text.find(CODEX_MARK), text.rfind(CODEX_MARK)) {
                (Some(a), Some(b)) if b > a => format!("{}{}", &text[..a], text[b + CODEX_MARK.len()..].trim_start_matches('\n')),
                _ => text.clone(),
            };
            if on && (rest.contains("[features]") || rest.lines().any(|l| l.trim_start().starts_with("sandbox_mode"))) {
                return Err(format!("{} already sets sandbox_mode or [features]; change it by hand", path.display()));
            }
            let out = if on { format!("{block}{rest}") } else { rest };
            if out == text { Ok(()) } else { write_atomic(&path, &out) }
        }
        _ => Err(format!("{id} has no settings that can limit it to Tsukimi")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn connect_keeps_everything_else_and_backs_up_once() {
        let tmp = std::env::temp_dir().join(format!("tsukimi-ai-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        let home = tmp.join("home");
        std::fs::create_dir_all(home.join(".gemini")).unwrap();
        let cfg = home.join(".gemini/settings.json");
        std::fs::write(&cfg, "{\"theme\":\"dark\",\"mcpServers\":{\"other\":{\"command\":\"x\"}},\"a\":1}").unwrap();
        let mcp = tmp.join("tsukimi-mcp.exe");
        std::fs::write(&mcp, "").unwrap();
        set_connected(&home, "gemini", &mcp, true).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        assert_eq!(v["mcpServers"]["tsukimi"]["args"][1], "gemini");
        // Key order is kept (people read these files).
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["theme", "mcpServers", "a"]);
        assert!(home.join(".gemini/settings.json.before-tsukimi").exists());
        set_connected(&home, "gemini", &mcp, false).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&cfg).unwrap()).unwrap();
        assert!(v["mcpServers"].get("tsukimi").is_none());
        assert_eq!(v["mcpServers"]["other"]["command"], "x");
        // A broken file is left alone.
        std::fs::write(&cfg, "{ not json").unwrap();
        assert!(set_connected(&home, "gemini", &mcp, true).is_err());
        assert_eq!(std::fs::read_to_string(&cfg).unwrap(), "{ not json");

        // Codex: TOML table added and taken out exactly.
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let toml = home.join(".codex/config.toml");
        let orig = "model = \"o4\"\n\n[mcp_servers.other]\ncommand = \"y\"\n";
        std::fs::write(&toml, orig).unwrap();
        set_connected(&home, "codex", &mcp, true).unwrap();
        let t = std::fs::read_to_string(&toml).unwrap();
        assert!(t.contains("[mcp_servers.tsukimi]") && t.contains("[mcp_servers.other]"));
        set_connected(&home, "codex", &mcp, false).unwrap();
        assert_eq!(std::fs::read_to_string(&toml).unwrap().trim_end(), orig.trim_end());

        // Work folder locks, on and off.
        let work = tmp.join("work");
        set_only("claude-code", &work, true).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(work.join(".claude/settings.json")).unwrap()).unwrap();
        assert!(v["permissions"]["deny"].as_array().unwrap().iter().any(|x| x == "Bash"));
        set_only("claude-code", &work, false).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(work.join(".claude/settings.json")).unwrap()).unwrap();
        assert!(v["permissions"]["deny"].as_array().unwrap().is_empty());
        std::fs::create_dir_all(work.join(".codex")).unwrap();
        std::fs::write(work.join(".codex/config.toml"), "model = \"o4\"\n").unwrap();
        set_only("codex", &work, true).unwrap();
        assert!(std::fs::read_to_string(work.join(".codex/config.toml")).unwrap().starts_with(CODEX_MARK));
        set_only("codex", &work, false).unwrap();
        assert_eq!(std::fs::read_to_string(work.join(".codex/config.toml")).unwrap(), "model = \"o4\"\n");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
