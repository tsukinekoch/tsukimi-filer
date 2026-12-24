//! Tsukimi MCP server: the Tsukimi engine as tools for AI agents.
//!
//! Every change goes through the same [`Engine`] as the GUI and the CLI, so
//! it lands in the same journal and can be undone from any of them. The
//! agent is allowed everything the scope admits; in exchange nothing is
//! ever overwritten or deleted for good.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig};
use rmcp::{tool, tool_handler, tool_router, ServerHandler};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tsukimi_core::{Actor, Engine};

const DEFAULT_SEARCH_LIMIT: usize = 200;
const MAX_SEARCH_LIMIT: usize = 5000;
const DEFAULT_HISTORY_LIMIT: usize = 50;

const INSTRUCTIONS: &str = "Tsukimi file tools. Every change is recorded in a journal \
and can be undone with `undo`. `trash` moves items to Tsukimi's own trash (restorable), \
nothing is deleted for good, and no tool overwrites an existing file: pick a free \
destination name instead. `undo` without an id reverses only your own latest change, \
never the person's.";

#[derive(Clone)]
pub struct TsukimiServer {
    engine: Arc<Engine>,
    agent: Actor,
    tool_router: ToolRouter<Self>,
}

#[derive(Deserialize, JsonSchema)]
pub struct PathArgs {
    /// Absolute path.
    pub path: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct FromToArgs {
    /// Existing absolute path.
    pub from: String,
    /// Destination absolute path. It must not exist yet.
    pub to: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct ReadTextArgs {
    /// Absolute path of the file.
    pub path: String,
    /// How much to read (default 256 KB, at most 1 MB).
    pub max_bytes: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
pub struct CompressArgs {
    /// Absolute paths, all in the same folder.
    pub paths: Vec<String>,
    /// Absolute path of the archive to write (optional). Ending in .7z makes a 7z.
    pub dest: Option<String>,
    /// "zip" (default) or "7z", for the name chosen when `dest` is not given.
    pub format: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
pub struct ExtractArgs {
    /// Absolute path of the archive (zip, 7z, tar, tar.gz; on Windows also rar and others).
    pub archive: String,
    /// Absolute path of the folder to create (optional).
    pub dest: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
pub struct TrashIdsArgs {
    /// Ids from list_trash.
    pub ids: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
pub struct SearchArgs {
    /// Folder to search below.
    pub root: String,
    /// Space-separated terms; every plain term must appear in the name
    /// (case-insensitive). Filters: `ext:pdf,docx`, `size:>10MB` (also `<`,
    /// `a..b`), `modified:>2026-12-01` / `modified:2026-12` / `modified:today`
    /// (dates in UTC), `created:` likewise, `content:"some text"` (text
    /// files up to 32 MB), `type:file` or `type:folder`, `-word` to exclude.
    pub query: String,
    /// Maximum hits to return (default 200, at most 5000).
    pub limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
pub struct HistoryArgs {
    /// How many of the newest journal entries to return (default 50).
    pub limit: Option<usize>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct RenameItem {
    /// Existing absolute path.
    pub path: String,
    /// New file name only (no folder); the item stays in its folder.
    pub new_name: String,
}

#[derive(Deserialize, JsonSchema)]
pub struct RenameArgs {
    /// Renames applied together as one undoable step. Nothing changes unless all are valid.
    pub items: Vec<RenameItem>,
}

#[derive(Deserialize, JsonSchema)]
pub struct UndoArgs {
    /// Journal entry id to undo. Omit to undo your own latest change.
    pub id: Option<String>,
}

impl TsukimiServer {
    pub fn new(engine: Engine, agent_name: impl Into<String>) -> Self {
        Self {
            engine: Arc::new(engine),
            agent: Actor::Agent {
                name: agent_name.into(),
            },
            tool_router: Self::tool_router(),
        }
    }

    /// Run engine work on the blocking pool (the engine waits on the disk)
    /// and turn the outcome into a tool result. Structured content must be
    /// an object, so lists are wrapped by the caller.
    async fn run<T, F>(&self, f: F) -> CallToolResult
    where
        T: Serialize + Send + 'static,
        F: FnOnce(&Engine, &Actor) -> tsukimi_core::Result<T> + Send + 'static,
    {
        let engine = self.engine.clone();
        let agent = self.agent.clone();
        let outcome = tokio::task::spawn_blocking(move || f(&engine, &agent)).await;
        match outcome {
            Ok(Ok(v)) => match serde_json::to_value(v) {
                Ok(v) => CallToolResult::structured(v),
                Err(e) => error(e.to_string()),
            },
            Ok(Err(e)) => error(e.to_string()),
            Err(e) => error(e.to_string()),
        }
    }
}

fn error(message: String) -> CallToolResult {
    CallToolResult::structured_error(json!({ "error": message }))
}

fn wrap(key: &str, v: impl Serialize) -> Value {
    json!({ key: v })
}

#[tool_router]
impl TsukimiServer {
    #[tool(
        description = "List a folder: name, path, kind, size (files only) and modified time of each entry, folders first.",
        annotations(read_only_hint = true)
    )]
    async fn list_dir(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, _| Ok(wrap("entries", e.list(&PathBuf::from(a.path))?)))
            .await
    }

    #[tool(
        description = "Details of one file or folder.",
        annotations(read_only_hint = true)
    )]
    async fn stat(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, _| e.stat(&PathBuf::from(a.path))).await
    }

    #[tool(
        description = "Total size of a folder (bytes, file and folder counts, unreadable entries), computed in parallel. Links are not followed.",
        annotations(read_only_hint = true)
    )]
    async fn folder_size(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, _| e.size(&PathBuf::from(a.path))).await
    }

    #[tool(
        description = "Find files and folders below a folder, by name and optional filters (ext:, size:, modified:, created:, content:, type:, -word). See the query field.",
        annotations(read_only_hint = true)
    )]
    async fn search(&self, Parameters(a): Parameters<SearchArgs>) -> CallToolResult {
        let limit = a
            .limit
            .unwrap_or(DEFAULT_SEARCH_LIMIT)
            .clamp(1, MAX_SEARCH_LIMIT);
        self.run(move |e, _| {
            e.search(
                &PathBuf::from(a.root),
                &a.query,
                limit,
                &AtomicBool::new(false),
            )
        })
        .await
    }

    #[tool(
        description = "Recent journal entries (newest last), by the person and by agents. Use an entry's id with `undo`.",
        annotations(read_only_hint = true)
    )]
    async fn history(&self, Parameters(a): Parameters<HistoryArgs>) -> CallToolResult {
        let limit = a.limit.unwrap_or(DEFAULT_HISTORY_LIMIT);
        self.run(move |e, _| {
            let h = e.history()?;
            let start = h.len().saturating_sub(limit);
            Ok(wrap("entries", &h[start..]))
        })
        .await
    }

    #[tool(
        description = "Create a folder. Its parent must exist.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn make_dir(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, who| e.mkdir(&PathBuf::from(a.path), who.clone()))
            .await
    }

    #[tool(
        description = "Move or rename a file or folder. Fails if the destination exists.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn move_path(&self, Parameters(a): Parameters<FromToArgs>) -> CallToolResult {
        self.run(move |e, who| {
            e.move_path(&PathBuf::from(a.from), &PathBuf::from(a.to), who.clone())
        })
        .await
    }

    #[tool(
        description = "Copy a file or folder. Fails if the destination exists.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn copy_path(&self, Parameters(a): Parameters<FromToArgs>) -> CallToolResult {
        self.run(move |e, who| e.copy(&PathBuf::from(a.from), &PathBuf::from(a.to), who.clone()))
            .await
    }

    #[tool(
        description = "Move a file or folder to Tsukimi's trash. It can be restored with `undo`.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn trash(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, who| e.trash(&PathBuf::from(a.path), who.clone()))
            .await
    }

    #[tool(
        description = "Rename several items inside their own folders as one undoable step. Nothing changes if any new name collides or is not allowed on Windows.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn rename(&self, Parameters(a): Parameters<RenameArgs>) -> CallToolResult {
        self.run(move |e, who| {
            let items: Vec<_> = a
                .items
                .into_iter()
                .map(|i| (PathBuf::from(i.path), i.new_name))
                .collect();
            e.rename_batch(&items, who.clone())
        })
        .await
    }

    #[tool(
        description = "Undo a journal entry by id, or without an id your own latest change that is not undone yet. The undo is itself journaled.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false
        )
    )]
    async fn undo(&self, Parameters(a): Parameters<UndoArgs>) -> CallToolResult {
        self.run(move |e, who| match a.id {
            Some(id) => e.undo(&id, who.clone()),
            None => e.undo_last_by(who, who.clone()),
        })
        .await
    }

    #[tool(
        description = "Read the start of a text file (UTF-8, UTF-16 with BOM or Shift_JIS). `max_bytes` defaults to 256 KB, at most 1 MB. Tells you when the file looks binary or is longer than what was read.",
        annotations(read_only_hint = true)
    )]
    async fn read_text(&self, Parameters(a): Parameters<ReadTextArgs>) -> CallToolResult {
        let max = a.max_bytes.unwrap_or(256 * 1024).clamp(1, 1 << 20);
        self.run(move |e, _| e.peek_text(&PathBuf::from(a.path), max)).await
    }

    #[tool(
        description = "Create a new empty file. Fails if something already has that name. Undo sends it to the trash.",
        annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = false)
    )]
    async fn create_file(&self, Parameters(a): Parameters<PathArgs>) -> CallToolResult {
        self.run(move |e, who| e.create_file(&PathBuf::from(a.path), who.clone())).await
    }

    #[tool(
        description = "Compress files and folders that are in one folder into a zip or 7z. Without `dest`, the archive goes next to them, named after the first one (numbered if taken). Undo sends it to the trash.",
        annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = false)
    )]
    async fn compress(&self, Parameters(a): Parameters<CompressArgs>) -> CallToolResult {
        self.run(move |e, who| {
            let srcs: Vec<PathBuf> = a.paths.iter().map(PathBuf::from).collect();
            let dest = a.dest.map(PathBuf::from);
            let format = a.format.as_deref().unwrap_or("zip");
            e.compress_as(&srcs, dest.as_deref(), format, who.clone(), &AtomicBool::new(false), &|_| {})
        })
        .await
    }

    #[tool(
        description = "Extract an archive (zip, 7z, tar, tar.gz; on Windows also rar and others) into a new folder. Without `dest`, the folder goes next to the archive, named after it (numbered if taken). Entries whose names would escape the folder are skipped and listed. Undo sends the folder to the trash.",
        annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = false)
    )]
    async fn extract(&self, Parameters(a): Parameters<ExtractArgs>) -> CallToolResult {
        self.run(move |e, who| {
            let dest = a.dest.map(PathBuf::from);
            e.extract(&PathBuf::from(a.archive), dest.as_deref(), who.clone(), &AtomicBool::new(false), &|_| {})
        })
        .await
    }

    #[tool(
        description = "List what is in Tsukimi's trash (newest first): id, original path, when it was trashed.",
        annotations(read_only_hint = true)
    )]
    async fn list_trash(&self) -> CallToolResult {
        self.run(move |e, _| Ok(wrap("items", &e.trash_list()?))).await
    }

    #[tool(
        description = "Put trash items (by id from list_trash) back where they were. Fails for an item whose original place is taken.",
        annotations(read_only_hint = false, destructive_hint = false, idempotent_hint = false)
    )]
    async fn restore_from_trash(&self, Parameters(a): Parameters<TrashIdsArgs>) -> CallToolResult {
        self.run(move |e, who| Ok(wrap("entries", &e.trash_restore(&a.ids, who.clone())?))).await
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for TsukimiServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("tsukimi", env!("CARGO_PKG_VERSION")))
            .with_instructions(INSTRUCTIONS)
    }
}
