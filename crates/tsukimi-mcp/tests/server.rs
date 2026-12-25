//! Talks to the MCP server the way an AI client does: over a byte stream,
//! with real `initialize`, `tools/list` and `tools/call` messages.

use std::fs;
use std::path::Path;

use rmcp::model::{CallToolRequestParams, CallToolResult};
use rmcp::service::{RoleClient, RunningService};
use rmcp::ServiceExt;
use serde_json::{json, Map, Value};
use tempfile::TempDir;
use tsukimi_core::{Actor, Engine, Scope};
use tsukimi_mcp::TsukimiServer;

struct Fixture {
    tmp: TempDir,
    client: RunningService<RoleClient, ()>,
}

impl Fixture {
    async fn new(root: Option<&str>) -> Self {
        let tmp = TempDir::new().unwrap();
        fs::create_dir(tmp.path().join("work")).unwrap();
        fs::create_dir(tmp.path().join("work-secret")).unwrap();
        let scope = match root {
            Some(r) => Scope::new([tmp.path().join(r)]).unwrap(),
            None => Scope::unrestricted(),
        };
        let engine = Engine::open(&tmp.path().join("data"), scope).unwrap();
        let (client_io, server_io) = tokio::io::duplex(1 << 16);
        tokio::spawn(async move {
            let server = TsukimiServer::new(engine, "claude")
                .serve(server_io)
                .await
                .unwrap();
            server.waiting().await.unwrap();
        });
        let client = ().serve(client_io).await.unwrap();
        Self { tmp, client }
    }

    fn path(&self, rel: &str) -> String {
        self.tmp.path().join(rel).to_string_lossy().into_owned()
    }

    async fn call(&self, tool: &str, args: Value) -> CallToolResult {
        let args: Map<String, Value> = serde_json::from_value(args).unwrap();
        self.client
            .call_tool(CallToolRequestParams::new(tool.to_owned()).with_arguments(args))
            .await
            .unwrap()
    }

    async fn ok(&self, tool: &str, args: Value) -> Value {
        let r = self.call(tool, args).await;
        assert_ne!(
            r.is_error,
            Some(true),
            "{tool} failed: {:?}",
            r.structured_content
        );
        r.structured_content.unwrap()
    }

    async fn err(&self, tool: &str, args: Value) -> String {
        let r = self.call(tool, args).await;
        assert_eq!(r.is_error, Some(true), "{tool} should have failed");
        r.structured_content.unwrap()["error"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

fn exists(p: &str) -> bool {
    Path::new(p).exists()
}

#[tokio::test]
async fn lists_every_tool_with_read_only_hints() {
    let f = Fixture::new(None).await;
    let tools = f.client.list_all_tools().await.unwrap();
    let mut names: Vec<_> = tools.iter().map(|t| t.name.to_string()).collect();
    names.sort();
    assert_eq!(
        names,
        [
            "compress",
            "copy_path",
            "create_file",
            "extract",
            "folder_size",
            "history",
            "list_dir",
            "list_trash",
            "make_dir",
            "move_path",
            "read_text",
            "rename",
            "restore_from_trash",
            "search",
            "stat",
            "trash",
            "undo"
        ]
    );
    let read_only = |n: &str| {
        tools
            .iter()
            .find(|t| t.name == n)
            .and_then(|t| t.annotations.as_ref())
            .and_then(|a| a.read_only_hint)
    };
    assert_eq!(read_only("list_dir"), Some(true));
    assert_eq!(read_only("trash"), Some(false));
}

#[tokio::test]
async fn trash_is_journaled_as_the_agent_and_undoable() {
    let f = Fixture::new(None).await;
    let file = f.path("work/a.txt");
    fs::write(&file, "hello").unwrap();

    let entry = f.ok("trash", json!({ "path": file })).await;
    assert_eq!(entry["actor"], json!({ "type": "agent", "name": "claude" }));
    assert!(!exists(&file));

    f.ok("undo", json!({})).await;
    assert_eq!(fs::read_to_string(&file).unwrap(), "hello");
}

#[tokio::test]
async fn undo_without_id_never_reverses_the_persons_change() {
    let f = Fixture::new(None).await;
    f.ok("make_dir", json!({ "path": f.path("work/by-agent") }))
        .await;

    // The person makes a change in the GUI after the agent did.
    let human = Engine::open(&f.tmp.path().join("data"), Scope::unrestricted()).unwrap();
    human
        .mkdir(&f.tmp.path().join("work/by-human"), Actor::Human)
        .unwrap();

    f.ok("undo", json!({})).await;
    assert!(
        !exists(&f.path("work/by-agent")),
        "the agent's own change is undone"
    );
    assert!(
        exists(&f.path("work/by-human")),
        "the person's change is left alone"
    );

    let msg = f.err("undo", json!({})).await;
    assert!(msg.contains("nothing to undo"), "{msg}");
}

#[tokio::test]
async fn never_overwrites_and_reports_why() {
    let f = Fixture::new(None).await;
    fs::write(f.path("work/a.txt"), "a").unwrap();
    fs::write(f.path("work/b.txt"), "b").unwrap();
    let msg = f
        .err(
            "copy_path",
            json!({ "from": f.path("work/a.txt"), "to": f.path("work/b.txt") }),
        )
        .await;
    assert!(msg.contains("already exists"), "{msg}");
    assert_eq!(fs::read_to_string(f.path("work/b.txt")).unwrap(), "b");
}

#[tokio::test]
async fn root_keeps_the_agent_out_of_neighbouring_folders() {
    let f = Fixture::new(Some("work")).await;
    fs::write(f.path("work-secret/key.txt"), "secret").unwrap();
    let msg = f
        .err("list_dir", json!({ "path": f.path("work-secret") }))
        .await;
    assert!(msg.contains("outside the allowed roots"), "{msg}");
    f.err("trash", json!({ "path": f.path("work-secret/key.txt") }))
        .await;
    assert!(exists(&f.path("work-secret/key.txt")));
}

#[tokio::test]
async fn rename_search_and_history_round_trip() {
    let f = Fixture::new(None).await;
    fs::write(f.path("work/IMG_1.jpg"), "").unwrap();
    fs::write(f.path("work/IMG_2.jpg"), "").unwrap();
    f.ok(
        "rename",
        json!({ "items": [
            { "path": f.path("work/IMG_1.jpg"), "new_name": "camp_1.jpg" },
            { "path": f.path("work/IMG_2.jpg"), "new_name": "camp_2.jpg" },
        ] }),
    )
    .await;
    let found = f
        .ok("search", json!({ "root": f.path("work"), "query": "camp" }))
        .await;
    assert_eq!(found["hits"].as_array().unwrap().len(), 2);

    let listed = f.ok("list_dir", json!({ "path": f.path("work") })).await;
    assert_eq!(listed["entries"].as_array().unwrap().len(), 2);

    let history = f.ok("history", json!({ "limit": 1 })).await;
    assert_eq!(history["entries"][0]["op"]["type"], "rename_batch");

    f.ok("undo", json!({})).await;
    assert!(exists(&f.path("work/IMG_1.jpg")) && exists(&f.path("work/IMG_2.jpg")));
}

#[tokio::test]
async fn the_trash_and_journal_cannot_be_touched() {
    let f = Fixture::new(None).await;
    let msg = f
        .err("trash", json!({ "path": f.path("data/journal.jsonl") }))
        .await;
    assert!(msg.contains("outside the allowed roots"), "{msg}");
}

#[tokio::test]
async fn zip_round_trip_and_trash_restore() {
    let f = Fixture::new(None).await;
    fs::create_dir_all(f.path("work/docs")).unwrap();
    fs::write(f.path("work/docs/a.txt"), "月見").unwrap();
    let z = f.ok("compress", json!({ "paths": [f.path("work/docs")] })).await;
    let zip = z["output"].as_str().unwrap().to_owned();
    assert!(zip.ends_with("docs.zip"), "{zip}");
    let x = f.ok("extract", json!({ "archive": zip })).await;
    let out = x["output"].as_str().unwrap().to_owned();
    let text = f.ok("read_text", json!({ "path": format!("{out}/docs/a.txt") })).await;
    assert_eq!(text["text"], "月見");
    f.ok("trash", json!({ "path": f.path("work/docs/a.txt") })).await;
    let items = f.ok("list_trash", json!({})).await;
    let id = items["items"][0]["id"].as_str().unwrap().to_owned();
    f.ok("restore_from_trash", json!({ "ids": [id] })).await;
    assert!(exists(&f.path("work/docs/a.txt")));
}

/// Every file and folder under `dir`, with each file's bytes.
fn snapshot(dir: &Path) -> Vec<(String, Option<Vec<u8>>)> {
    let mut out = Vec::new();
    fn walk(base: &Path, dir: &Path, out: &mut Vec<(String, Option<Vec<u8>>)>) {
        for e in fs::read_dir(dir).unwrap().flatten() {
            let p = e.path();
            let rel = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            if p.is_dir() {
                out.push((rel, None));
                walk(base, &p, out);
            } else {
                out.push((rel, Some(fs::read(&p).unwrap())));
            }
        }
    }
    walk(dir, dir, &mut out);
    out.sort();
    out
}

/// "Whatever the AI changes can be put back": each tool that changes
/// something, then `undo`, leaves the folder exactly as it was, names and
/// contents.
#[tokio::test]
async fn every_change_an_agent_makes_can_be_undone() {
    let f = Fixture::new(None).await;
    fs::create_dir_all(f.path("work/docs/sub")).unwrap();
    fs::write(f.path("work/docs/a.txt"), "月見").unwrap();
    fs::write(f.path("work/docs/sub/b.bin"), [0u8, 1, 2, 255]).unwrap();
    fs::write(f.path("work/c.txt"), "c").unwrap();
    let work = f.tmp.path().join("work");
    let before = snapshot(&work);
    let steps: Vec<(&str, Value)> = vec![
        ("make_dir", json!({ "path": f.path("work/new") })),
        ("move_path", json!({ "from": f.path("work/docs"), "to": f.path("work/moved") })),
        ("move_path", json!({ "from": f.path("work/c.txt"), "to": f.path("work/docs/sub/c.txt") })),
        ("copy_path", json!({ "from": f.path("work/docs"), "to": f.path("work/docs-copy") })),
        ("trash", json!({ "path": f.path("work/docs") })),
        ("trash", json!({ "path": f.path("work/c.txt") })),
        ("rename", json!({ "items": [{ "path": f.path("work/c.txt"), "new_name": "d.txt" }, { "path": f.path("work/docs/a.txt"), "new_name": "A.txt" }] })),
        ("create_file", json!({ "path": f.path("work/empty.txt") })),
        ("compress", json!({ "paths": [f.path("work/docs")] })),
        ("compress", json!({ "paths": [f.path("work/docs"), f.path("work/c.txt")], "format": "7z", "dest": f.path("work/both.7z") })),
    ];
    for (tool, args) in steps {
        f.ok(tool, args.clone()).await;
        assert_ne!(snapshot(&work), before, "{tool} changed nothing: {args}");
        let r = f.call("undo", json!({})).await;
        assert_ne!(r.is_error, Some(true), "undo after {tool}: {:?}", r.structured_content);
        assert_eq!(snapshot(&work), before, "undo did not put back {tool} {args}");
    }
    // Extract, then undo: the new folder goes, the archive stays.
    let z = f.ok("compress", json!({ "paths": [f.path("work/docs")] })).await;
    let with_zip = snapshot(&work);
    f.ok("extract", json!({ "archive": z["output"], "dest": f.path("work/out") })).await;
    let r = f.call("undo", json!({})).await; assert_ne!(r.is_error, Some(true), "undo #1: {:?}", r.structured_content);
    assert_eq!(snapshot(&work), with_zip);
    // Restoring from the trash is the undo of the trash: the folder is
    // back as it was.
    let r = f.call("undo", json!({})).await; assert_ne!(r.is_error, Some(true), "undo zip: {:?}", r.structured_content);
    f.ok("trash", json!({ "path": f.path("work/c.txt") })).await;
    let items = f.ok("list_trash", json!({})).await;
    // The trash also holds what earlier undos took away; pick c.txt by name.
    let id = items["items"].as_array().unwrap().iter()
        .find(|i| i["name"] == "c.txt")
        .and_then(|i| i["id"].as_str()).unwrap().to_owned();
    f.ok("restore_from_trash", json!({ "ids": [id] })).await;
    assert_eq!(snapshot(&work), before);
}
