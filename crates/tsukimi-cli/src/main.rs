//! `tsukimi` — JSON command line front end to the Tsukimi engine.
//! Every command prints one JSON value on stdout, so scripts and AI agents
//! can parse the result. Errors print `{"error": "..."}` and exit with 1.

use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use serde_json::{json, Value};
use tsukimi_core::{Actor, Engine, Scope};

#[derive(Parser)]
#[command(name = "tsukimi", version, about)]
struct Cli {
    /// Record changes as made by this agent instead of by a human.
    #[arg(long, global = true)]
    agent: Option<String>,
    /// Restrict every operation to these folders (repeatable).
    #[arg(long = "root", global = true)]
    roots: Vec<PathBuf>,
    /// Where the journal and trash live. Defaults to TSUKIMI_DATA_DIR, then
    /// %LOCALAPPDATA%\tsukimi or ~/.local/share/tsukimi.
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// List a folder.
    Ls { path: PathBuf },
    /// Show one entry.
    Stat { path: PathBuf },
    /// Total size of a folder, computed in parallel.
    Size { path: PathBuf },
    Mkdir { path: PathBuf },
    Mv { from: PathBuf, to: PathBuf },
    Cp { from: PathBuf, to: PathBuf },
    /// Move to Tsukimi's trash (undoable).
    Trash { path: PathBuf },
    /// Undo a journal entry, or the latest one when no id is given.
    Undo { id: Option<String> },
    /// Print the journal, newest last.
    Log {
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(v) => {
            println!("{v}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            println!("{}", json!({ "error": e.to_string() }));
            ExitCode::FAILURE
        }
    }
}

fn run(cli: Cli) -> Result<Value, Box<dyn std::error::Error>> {
    let scope = if cli.roots.is_empty() {
        Scope::unrestricted()
    } else {
        Scope::new(&cli.roots)?
    };
    let data_dir = cli.data_dir.unwrap_or_else(default_data_dir);
    let engine = Engine::open(&data_dir, scope)?;
    let actor = match cli.agent {
        Some(name) => Actor::Agent { name },
        None => Actor::Human,
    };
    let v = match cli.cmd {
        Cmd::Ls { path } => serde_json::to_value(engine.list(&path)?)?,
        Cmd::Stat { path } => serde_json::to_value(engine.stat(&path)?)?,
        Cmd::Size { path } => serde_json::to_value(engine.size(&path)?)?,
        Cmd::Mkdir { path } => serde_json::to_value(engine.mkdir(&path, actor)?)?,
        Cmd::Mv { from, to } => serde_json::to_value(engine.move_path(&from, &to, actor)?)?,
        Cmd::Cp { from, to } => serde_json::to_value(engine.copy(&from, &to, actor)?)?,
        Cmd::Trash { path } => serde_json::to_value(engine.trash(&path, actor)?)?,
        Cmd::Undo { id: Some(id) } => serde_json::to_value(engine.undo(&id, actor)?)?,
        Cmd::Undo { id: None } => serde_json::to_value(engine.undo_last(actor)?)?,
        Cmd::Log { limit } => {
            let h = engine.history()?;
            let start = h.len().saturating_sub(limit);
            serde_json::to_value(&h[start..])?
        }
    };
    Ok(v)
}

fn default_data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("TSUKIMI_DATA_DIR") {
        return d.into();
    }
    if let Some(d) = std::env::var_os("LOCALAPPDATA") {
        return PathBuf::from(d).join("tsukimi");
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    home.join(".local/share/tsukimi")
}
