use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("io error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("path is outside the allowed roots: {0}")]
    OutOfScope(PathBuf),
    #[error("this place is kept from AI agents and cannot be changed by them: {0}")]
    Guarded(PathBuf),
    #[error("this folder is hidden from AI agents: {0}")]
    Hidden(PathBuf),
    #[error("invalid path: {0}")]
    InvalidPath(PathBuf),
    #[error("destination already exists: {0}")]
    AlreadyExists(PathBuf),
    #[error("journal entry not found: {0}")]
    EntryNotFound(String),
    #[error("journal entry {0} cannot be undone")]
    NotUndoable(String),
    #[error("cancelled")]
    Cancelled,
    #[error("cannot put a folder inside itself: {0}")]
    IntoItself(PathBuf),
    #[error("journal error: {0}")]
    Journal(String),
}

pub type Result<T> = std::result::Result<T, Error>;

pub(crate) trait IoContext<T> {
    fn at(self, path: impl Into<PathBuf>) -> Result<T>;
}

impl<T> IoContext<T> for std::io::Result<T> {
    fn at(self, path: impl Into<PathBuf>) -> Result<T> {
        self.map_err(|source| Error::Io {
            path: path.into(),
            source,
        })
    }
}
