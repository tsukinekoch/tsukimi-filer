//! Tsukimi core: the single file-operation engine behind the GUI, the CLI and
//! the MCP server. Every change goes through [`Engine`], so every change is
//! journaled and can be undone no matter which front end made it.

mod archive;
mod data_dir;
mod dirsize;
mod engine;
mod error;
mod journal;
mod rename;
mod search;
mod scope;
mod transfer;
mod trash;

pub use data_dir::default_data_dir;
pub use dirsize::{dir_size, DirSize};
pub use engine::{entry_info, ArchiveOutcome, Engine, EntryInfo, EntryKind, TextPeek, TransferOutcome};
pub use error::{Error, Result};
pub use journal::{Actor, JournalEntry, CreateHow, Op, RenamePair};
pub use rename::validate_name;
pub use search::SearchResult;
pub use scope::{Scope, AI_SETTINGS_NAMES};
pub use trash::TrashItem;
pub use transfer::{unique_name, Conflict, Plan, Progress, TransferMode, TransferRecord, DEFAULT_DUPLICATE_TEMPLATE};
