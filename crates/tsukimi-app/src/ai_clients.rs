//! AI apps on this PC that can use Tsukimi through MCP: where each keeps
//! its settings, and whether Tsukimi is already in them.

use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Serialize)]
pub struct AiClient {
    pub id: &'static str,
    /// Its settings folder or file was found.
    pub found: bool,
    /// Tsukimi is already listed in its MCP settings.
    pub connected: bool,
    /// The file Tsukimi writes to when connecting.
    pub config: String,
}

fn appdata(home: &Path) -> PathBuf {
    std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(|| home.join("AppData").join("Roaming"))
}

/// (id, folder whose presence means installed, MCP settings file)
fn known(home: &Path) -> Vec<(&'static str, PathBuf, PathBuf)> {
    vec![
        ("claude-code", home.join(".claude"), home.join(".claude.json")),
        ("claude-desktop", appdata(home).join("Claude"), appdata(home).join("Claude").join("claude_desktop_config.json")),
        ("codex", home.join(".codex"), home.join(".codex").join("config.toml")),
        ("gemini", home.join(".gemini"), home.join(".gemini").join("settings.json")),
        ("cursor", home.join(".cursor"), home.join(".cursor").join("mcp.json")),
        ("copilot", home.join(".copilot"), home.join(".copilot").join("mcp-config.json")),
    ]
}

pub fn list(home: &Path) -> Vec<AiClient> {
    known(home)
        .into_iter()
        .map(|(id, dir, config)| {
            let text = std::fs::read_to_string(&config).unwrap_or_default();
            AiClient {
                id,
                found: dir.exists() || config.exists(),
                // The server is registered under the name "tsukimi".
                connected: text.contains("\"tsukimi\"") || text.contains("[mcp_servers.tsukimi]"),
                config: config.display().to_string(),
            }
        })
        .collect()
}
