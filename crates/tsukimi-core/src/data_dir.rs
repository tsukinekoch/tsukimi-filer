use std::path::PathBuf;

/// Where the journal, the trash and the settings live when nothing else is
/// given: `TSUKIMI_DATA_DIR`, then `%LOCALAPPDATA%\tsukimi`, then
/// `~/.local/share/tsukimi`. Every front end uses this, so the GUI, the CLI
/// and the MCP server share one journal and one undo history.
pub fn default_data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("TSUKIMI_DATA_DIR") {
        return d.into();
    }
    if let Some(d) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(d).join("tsukimi");
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".local/share/tsukimi")
}
