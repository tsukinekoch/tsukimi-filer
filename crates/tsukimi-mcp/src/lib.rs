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
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for TsukimiServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("tsukimi", env!("CARGO_PKG_VERSION")))
            .with_instructions(INSTRUCTIONS)
    }
}
