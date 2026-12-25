//! `tsukimi-mcp` — MCP server over stdio. Add it to an MCP client (for
//! example Claude Code) as a stdio server. Logs go to stderr; stdout carries
//! the protocol only.

use std::path::PathBuf;
use std::process::ExitCode;

use clap::Parser;
use rmcp::transport::stdio;
use rmcp::ServiceExt;
use tsukimi_core::{default_data_dir, Engine, Scope};
use tsukimi_mcp::TsukimiServer;

#[derive(Parser)]
#[command(name = "tsukimi-mcp", version, about)]
struct Args {
    /// Name recorded in the journal for this agent's changes.
    #[arg(long, default_value = "mcp")]
    agent: String,
    /// Restrict every tool to these folders (repeatable). Without it the
    /// agent can reach the whole machine.
    #[arg(long = "root")]
    roots: Vec<PathBuf>,
    /// Where the journal and trash live. Defaults to TSUKIMI_DATA_DIR, then
    /// %LOCALAPPDATA%\tsukimi or ~/.local/share/tsukimi, shared with the GUI.
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

#[tokio::main]
async fn main() -> ExitCode {
    match run(Args::parse()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("tsukimi-mcp: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(args: Args) -> Result<(), Box<dyn std::error::Error>> {
    // Always an agent: the guarded places and the person's choices in
    // Tsukimi's settings (folders to hide, "only these folders") apply.
    let data_dir = args.data_dir.unwrap_or_else(default_data_dir);
    let scope = Scope::for_agent(&args.roots, &data_dir)?;
    let engine = Engine::open(&data_dir, scope)?;
    let service = TsukimiServer::new(engine, args.agent)
        .serve(stdio())
        .await?;
    service.waiting().await?;
    Ok(())
}
