//! The limits on AI agents: guarded places, hidden folders and "only these
//! folders", read from the person's settings while the agent runs.

use std::fs;
use std::path::Path;
use std::sync::atomic::AtomicBool;

use tempfile::TempDir;
use tsukimi_core::{Actor, Engine, Error, Scope};

fn agent() -> Actor {
    Actor::Agent { name: "test".into() }
}

fn settings(data: &Path, ai: serde_json::Value) {
    fs::create_dir_all(data).unwrap();
    // A new mtime even when written twice within the same tick.
    let p = data.join("settings.json");
    let before = fs::metadata(&p).and_then(|m| m.modified()).ok();
    loop {
        fs::write(&p, serde_json::json!({ "ai": ai }).to_string()).unwrap();
        if fs::metadata(&p).and_then(|m| m.modified()).ok() != before {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

fn setup() -> (TempDir, Engine) {
    let tmp = TempDir::new().unwrap();
    let t = tmp.path();
    for d in ["home/docs/private", "home/proj/.claude", "home/proj/src", "sys/win", "out"] {
        fs::create_dir_all(t.join(d)).unwrap();
    }
    fs::write(t.join("home/docs/private/secret.txt"), "pin 1234").unwrap();
    fs::write(t.join("home/docs/a.txt"), "a").unwrap();
    fs::write(t.join("home/proj/.claude/settings.json"), "{}").unwrap();
    fs::write(t.join("sys/win/kernel.dll"), "k").unwrap();
    let data = t.join("data");
    settings(&data, serde_json::json!({ "hidden": [t.join("home/docs/private")] }));
    let scope = Scope::for_agent(Vec::<&Path>::new(), &data).unwrap().guard([t.join("sys")]);
    (tmp, Engine::open(&data, scope).unwrap())
}

#[test]
fn hidden_folders_are_not_listed_read_searched_or_copied() {
    let (tmp, e) = setup();
    let t = tmp.path();
    let names: Vec<_> = e.list(&t.join("home/docs")).unwrap().into_iter().map(|x| x.name).collect();
    assert_eq!(names, ["a.txt"]);
    assert!(matches!(e.peek_text(&t.join("home/docs/private/secret.txt"), 100), Err(Error::Hidden(_))));
    assert!(matches!(e.list(&t.join("home/docs/private")), Err(Error::Hidden(_))));
    let found = e.search(&t.join("home"), "secret", 10, &AtomicBool::new(false)).unwrap();
    assert!(found.hits.is_empty());
    // Copying or measuring the folder around it would read it too.
    assert!(matches!(e.copy(&t.join("home/docs"), &t.join("out/docs"), agent()), Err(Error::Hidden(_))));
    assert!(matches!(e.size(&t.join("home/docs")), Err(Error::Hidden(_))));
    // Nor can it be carried off by moving its parent.
    assert!(e.move_path(&t.join("home/docs"), &t.join("out/docs"), agent()).is_err());
    assert!(t.join("home/docs/private/secret.txt").exists());
}

#[test]
fn guarded_places_can_be_read_but_not_changed() {
    let (tmp, e) = setup();
    let t = tmp.path();
    assert!(e.list(&t.join("sys/win")).is_ok());
    assert!(matches!(e.trash(&t.join("sys/win/kernel.dll"), agent()), Err(Error::Guarded(_))));
    assert!(matches!(e.mkdir(&t.join("sys/win/new"), agent()), Err(Error::Guarded(_))));
    // A folder that holds a guarded place cannot be moved or trashed.
    assert!(matches!(e.trash(&t.join("sys"), agent()), Err(Error::Guarded(_))));
    assert!(matches!(e.move_path(&t.join("sys"), &t.join("out/sys"), agent()), Err(Error::Guarded(_))));
    // Copying out is reading, so it is allowed.
    assert!(e.copy(&t.join("sys/win/kernel.dll"), &t.join("out/k.dll"), agent()).is_ok());
}

#[test]
fn an_agent_cannot_lift_its_own_limits() {
    let (tmp, e) = setup();
    let t = tmp.path();
    let s = t.join("home/proj/.claude/settings.json");
    assert!(matches!(e.trash(&s, agent()), Err(Error::Guarded(_))));
    assert!(matches!(e.move_path(&t.join("home/proj/.claude"), &t.join("out/c"), agent()), Err(Error::Guarded(_))));
    assert!(matches!(e.trash(&t.join("data/settings.json"), agent()), Err(Error::OutOfScope(_))));
    // The rest of the project is the agent's to work on.
    assert!(e.mkdir(&t.join("home/proj/src/new"), agent()).is_ok());
}

#[cfg(unix)]
#[test]
fn a_link_does_not_lead_into_a_hidden_folder() {
    let (tmp, e) = setup();
    let t = tmp.path();
    std::os::unix::fs::symlink(t.join("home/docs/private"), t.join("out/way-in")).unwrap();
    assert!(matches!(e.peek_text(&t.join("out/way-in/secret.txt"), 100), Err(Error::Hidden(_))));
}

#[test]
fn changes_to_the_settings_apply_while_the_agent_runs() {
    let (tmp, e) = setup();
    let t = tmp.path();
    assert!(e.list(&t.join("out")).is_ok());
    settings(&t.join("data"), serde_json::json!({ "scope": "picked", "roots": [t.join("home/proj")] }));
    assert!(matches!(e.list(&t.join("out")), Err(Error::OutOfScope(_))));
    assert!(e.list(&t.join("home/proj")).is_ok());
    // The hidden folder was taken off the list: it can be read again.
    settings(&t.join("data"), serde_json::json!({ "scope": "all" }));
    assert!(e.peek_text(&t.join("home/docs/private/secret.txt"), 100).is_ok());
    // "Only these folders" with none chosen allows nothing.
    settings(&t.join("data"), serde_json::json!({ "scope": "picked", "roots": [] }));
    assert!(e.list(&t.join("home")).is_err());
}

#[test]
fn the_person_is_not_limited() {
    let tmp = TempDir::new().unwrap();
    let t = tmp.path();
    fs::create_dir_all(t.join("a/.claude")).unwrap();
    let e = Engine::open(&t.join("data"), Scope::unrestricted()).unwrap();
    assert!(e.trash(&t.join("a/.claude"), Actor::Human).is_ok());
}
