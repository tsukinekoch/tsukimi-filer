use std::path::{Component, Path, PathBuf};

use crate::error::{Error, IoContext, Result};

/// Which parts of the file system the engine may touch.
///
/// Paths are resolved with `canonicalize` before they are compared, so a
/// symlink or junction cannot lead outside a root, and the comparison is
/// component-wise, so a root `C:\work` never admits `C:\work-secret`.
/// (Both mistakes were real vulnerabilities in other MCP file servers:
/// CVE-2025-53109 and CVE-2025-53110.)
#[derive(Debug, Clone)]
pub struct Scope {
    /// Canonical roots. Empty means unrestricted.
    roots: Vec<PathBuf>,
}

impl Scope {
    /// No restriction: every path on the machine is allowed.
    pub fn unrestricted() -> Self {
        Self { roots: Vec::new() }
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
        Ok(Self { roots })
    }

    pub fn is_unrestricted(&self) -> bool {
        self.roots.is_empty()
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
        if self.is_unrestricted() || self.roots.iter().any(|r| resolved.starts_with(r)) {
            Ok(resolved)
        } else {
            Err(Error::OutOfScope(resolved))
        }
    }
}
