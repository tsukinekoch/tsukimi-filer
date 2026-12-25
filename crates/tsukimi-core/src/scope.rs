use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use crate::error::{Error, IoContext, Result};

/// Which parts of the file system the engine may touch.
///
/// Paths are resolved with `canonicalize` before they are compared, so a
/// symlink or junction cannot lead outside a root, and the comparison is
/// component-wise, so a root `C:\work` never admits `C:\work-secret`.
/// (Both mistakes were real vulnerabilities in other MCP file servers:
/// CVE-2025-53109 and CVE-2025-53110.)
///
/// An agent's scope also has *guarded* places (Windows, programs, the AI
/// apps' own settings): it may read them but never change them, nor move
/// or delete a folder that holds one. *Hidden* folders, which the person
/// picks, are left out of listings and searches and cannot be read either.
/// The person's choices live in the shared `settings.json` and are read
/// again whenever that file changes, so an agent that is already running
/// follows them.
#[derive(Debug, Clone, Default)]
pub struct Scope {
    /// Canonical roots. Empty means unrestricted.
    roots: Vec<PathBuf>,
    guarded: Vec<PathBuf>,
    /// Windows, programs, AppData.
    system: Vec<PathBuf>,
    /// Inside a system place but open to changes: the temp folder
    /// (%LOCALAPPDATA%\Temp lives inside AppData).
    open: Vec<PathBuf>,
    /// Folder names that are guarded wherever they are (the AI apps' own
    /// settings folders, so that an agent cannot lift its own limits).
    guarded_names: Vec<&'static str>,
    live: Option<Arc<Live>>,
}

#[derive(Debug)]
struct Live {
    settings: PathBuf,
    state: Mutex<(Option<SystemTime>, Rules)>,
}

#[derive(Debug, Clone, Default)]
struct Rules {
    /// The person chose "only these folders".
    roots: Option<Vec<PathBuf>>,
    hidden: Vec<PathBuf>,
}

/// Settings folders of AI apps. An agent may not change them anywhere.
pub const AI_SETTINGS_NAMES: [&str; 7] = [".claude", ".claude.json", ".codex", ".gemini", ".cursor", ".copilot", ".vscode"];

impl Scope {
    /// No restriction: every path on the machine is allowed.
    pub fn unrestricted() -> Self {
        Self::default()
    }

    pub fn new<I, P>(roots: I) -> Result<Self>
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        let roots = roots
            .into_iter()
            .map(|r| r.as_ref().canonicalize().at(r.as_ref()))
            .collect::<Result<Vec<_>>>()?;
        Ok(Self { roots, ..Self::default() })
    }

    /// The scope for an AI agent: `roots` (may be empty), the system places
    /// that are always guarded, and the person's choices in
    /// `<data_dir>/settings.json` (`ai.scope`, `ai.roots`, `ai.hidden`).
    pub fn for_agent<I, P>(roots: I, data_dir: &Path) -> Result<Self>
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        let mut s = Self::new(roots)?;
        s.system = system_places().into_iter().filter_map(|p| p.canonicalize().ok()).collect();
        s.guarded_names = AI_SETTINGS_NAMES.to_vec();
        s.open = std::env::temp_dir().canonicalize().into_iter().collect();
        s.live = Some(Arc::new(Live { settings: data_dir.join("settings.json"), state: Mutex::new((None, Rules::default())) }));
        Ok(s)
    }

    /// Add places that may be read but not changed.
    pub fn guard<I: IntoIterator<Item = PathBuf>>(mut self, places: I) -> Self {
        self.guarded.extend(places.into_iter().filter_map(|p| p.canonicalize().ok()));
        self
    }

    pub fn is_unrestricted(&self) -> bool {
        self.roots.is_empty() && self.live.is_none() && self.guarded.is_empty() && self.system.is_empty()
    }

    fn rules(&self) -> Rules {
        let Some(live) = &self.live else { return Rules::default() };
        let mtime = std::fs::metadata(&live.settings).and_then(|m| m.modified()).ok();
        let Ok(mut st) = live.state.lock() else { return Rules::default() };
        if st.0 != mtime || mtime.is_none() {
            st.1 = read_rules(&live.settings);
            st.0 = mtime;
        }
        st.1.clone()
    }

    /// Resolve a path that must already exist.
    pub fn existing(&self, path: &Path) -> Result<PathBuf> {
        let resolved = path.canonicalize().at(path)?;
        self.check(resolved)
    }

    /// Resolve a path that may not exist yet (a destination). Its parent must
    /// exist; the final component must be a plain name.
    pub fn target(&self, path: &Path) -> Result<PathBuf> {
        let name = match path.components().next_back() {
            Some(Component::Normal(name)) => name.to_owned(),
            _ => return Err(Error::InvalidPath(path.to_owned())),
        };
        let parent = match path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p,
            _ => Path::new("."),
        };
        let resolved = parent.canonicalize().at(parent)?.join(name);
        self.check(resolved)
    }

    fn check(&self, resolved: PathBuf) -> Result<PathBuf> {
        let rules = self.rules();
        let roots = rules.roots.as_ref().filter(|_| self.roots.is_empty()).unwrap_or(&self.roots);
        if !(roots.is_empty() || roots.iter().any(|r| resolved.starts_with(r))) {
            return Err(Error::OutOfScope(resolved));
        }
        if rules.hidden.iter().any(|h| resolved.starts_with(h)) {
            return Err(Error::Hidden(resolved));
        }
        Ok(resolved)
    }

    /// Whether `path` (already resolved) is a hidden folder or inside one.
    /// Listings and searches leave such entries out.
    pub fn is_hidden(&self, path: &Path) -> bool {
        self.rules().hidden.iter().any(|h| path.starts_with(h))
    }

    /// All hidden folders, for walks that must skip them.
    pub fn hidden(&self) -> Vec<PathBuf> {
        self.rules().hidden
    }

    /// A resolved path that is about to be read as a whole tree (copied,
    /// compressed, measured): no hidden folder may be inside it.
    pub fn whole(&self, path: PathBuf) -> Result<PathBuf> {
        match self.rules().hidden.iter().find(|h| h.starts_with(&path)) {
            Some(h) => Err(Error::Hidden(h.clone())),
            None => Ok(path),
        }
    }

    /// A resolved path that is about to change (or whose folder is about to
    /// be moved or deleted): it may not be a guarded place, be inside one,
    /// or hold one.
    pub fn changeable(&self, path: PathBuf) -> Result<PathBuf> {
        let opened = self.open.iter().any(|o| path.starts_with(o));
        let near = |g: &PathBuf| path.starts_with(g) || g.starts_with(&path);
        let guarded = self.guarded.iter().any(near) || (!opened && self.system.iter().any(near));
        let hit = guarded || self.rules().hidden.iter().any(|g| path.starts_with(g) || g.starts_with(&path));
        let named = path.components().any(|c| matches!(c, Component::Normal(n) if self.guarded_names.iter().any(|g| n.eq_ignore_ascii_case(g))));
        if hit || named {
            return Err(Error::Guarded(path));
        }
        // A folder that holds an AI settings folder one level down (a
        // project with its own .claude, for example) may still change; only
        // the settings themselves are kept.
        Ok(path)
    }
}

/// Windows, the installed programs and the per-user app data. On other
/// systems only the AI apps' settings are guarded (by name).
fn system_places() -> Vec<PathBuf> {
    let mut out = Vec::new();
    for v in ["SystemRoot", "windir", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "ProgramData"] {
        if let Some(p) = std::env::var_os(v) {
            out.push(PathBuf::from(p));
        }
    }
    if let Some(p) = std::env::var_os("APPDATA").map(PathBuf::from) {
        // ...\AppData\Roaming -> ...\AppData (Local and LocalLow too)
        out.push(p.parent().map(Path::to_path_buf).unwrap_or(p));
    }
    out
}

fn read_rules(settings: &Path) -> Rules {
    let Ok(text) = std::fs::read_to_string(settings) else { return Rules::default() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return Rules::default() };
    let ai = &v["ai"];
    let paths = |k: &str| -> Vec<PathBuf> {
        ai[k].as_array().into_iter().flatten().filter_map(|p| p.as_str()).filter_map(|p| Path::new(p).canonicalize().ok()).collect()
    };
    let picked = ai["scope"].as_str() == Some("picked");
    let roots = picked.then(|| paths("roots"));
    // "Only these folders" with none chosen (or none still there) allows
    // nothing, rather than everything.
    let roots = roots.map(|r| if r.is_empty() { vec![PathBuf::from("\u{0}nothing")] } else { r });
    Rules { roots, hidden: paths("hidden") }
}
