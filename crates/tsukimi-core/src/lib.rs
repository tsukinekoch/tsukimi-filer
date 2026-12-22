//! Tsukimi core: the single file-operation engine behind the GUI, the CLI and
//! the MCP server. Every change goes through [`Engine`], so every change is
//! journaled and can be undone no matter which front end made it.

mod archive;
mod compare;
mod data_dir;
mod dirsize;
mod engine;
mod error;
mod journal;
mod preview;
mod rename;
mod scope;
mod search;
mod trash;

pub use compare::{Comparison, Diff, DiffKind};
pub use data_dir::default_data_dir;
pub use dirsize::{dir_size, DirSize};
pub use engine::{
    Engine, EntryInfo, EntryKind, TransferFailure, TransferItem, TransferMode, TransferReport,
};
pub use error::{Error, Result};
pub use journal::{Actor, JournalEntry, Op, RenamePair};
pub use preview::{read_text_preview, text_preview, PREVIEW_BYTES};
pub use rename::validate_name;
pub use scope::Scope;
pub use search::{SearchFilter, SearchResult};
