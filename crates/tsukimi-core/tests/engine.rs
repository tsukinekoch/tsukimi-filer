use std::fs;
use std::path::Path;

use tempfile::TempDir;
use tsukimi_core::{Actor, Engine, Error, Op, Scope};

fn agent() -> Actor {
    Actor::Agent { name: "test".into() }
}

fn setup(scope_root: Option<&str>) -> (TempDir, Engine) {
    let tmp = TempDir::new().unwrap();
    fs::create_dir(tmp.path().join("work")).unwrap();
    fs::create_dir(tmp.path().join("work-secret")).unwrap();
    let scope = match scope_root {
        Some(r) => Scope::new([tmp.path().join(r)]).unwrap(),
        None => Scope::unrestricted(),
    };
    let engine = Engine::open(&tmp.path().join("data"), scope).unwrap();
    (tmp, engine)
}

fn write(p: &Path, s: &str) {
    fs::write(p, s).unwrap();
}

#[test]
fn prefix_sibling_is_out_of_scope() {
    let (tmp, engine) = setup(Some("work"));
    let err = engine.list(&tmp.path().join("work-secret")).unwrap_err();
    assert!(matches!(err, Error::OutOfScope(_)));
    assert!(engine.list(&tmp.path().join("work")).is_ok());
}

#[test]
fn dotdot_cannot_escape() {
    let (tmp, engine) = setup(Some("work"));
    let sneaky = tmp.path().join("work").join("..").join("work-secret");
    assert!(matches!(engine.list(&sneaky), Err(Error::OutOfScope(_))));
}

#[cfg(unix)]
#[test]
fn symlink_cannot_escape() {
    let (tmp, engine) = setup(Some("work"));
    write(&tmp.path().join("work-secret/key.txt"), "secret");
    std::os::unix::fs::symlink(tmp.path().join("work-secret"), tmp.path().join("work/link")).unwrap();
    let err = engine.stat(&tmp.path().join("work/link/key.txt")).unwrap_err();
    assert!(matches!(err, Error::OutOfScope(_)));
}

#[test]
fn trash_then_undo_restores_file() {
    let (tmp, engine) = setup(None);
    let f = tmp.path().join("work/a.txt");
    write(&f, "hello");
    let entry = engine.trash(&f, agent()).unwrap();
    assert!(!f.exists());
    engine.undo(&entry.id, Actor::Human).unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "hello");
    // The same entry cannot be undone twice.
    assert!(matches!(engine.undo(&entry.id, Actor::Human), Err(Error::NotUndoable(_))));
}

#[test]
fn move_copy_mkdir_undo_last_in_reverse_order() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("a.txt"), "a");
    engine.mkdir(&w.join("sub"), agent()).unwrap();
    engine.move_path(&w.join("a.txt"), &w.join("sub/a.txt"), agent()).unwrap();
    engine.copy(&w.join("sub"), &w.join("sub2"), agent()).unwrap();
    assert!(w.join("sub2/a.txt").exists());

    engine.undo_last(Actor::Human).unwrap(); // copy
    assert!(!w.join("sub2").exists());
    engine.undo_last(Actor::Human).unwrap(); // move
    assert!(w.join("a.txt").exists());
    engine.undo_last(Actor::Human).unwrap(); // mkdir
    assert!(!w.join("sub").exists());

    let undos = engine
        .history()
        .unwrap()
        .into_iter()
        .filter(|e| matches!(e.op, Op::Undo { .. }))
        .count();
    assert_eq!(undos, 3);
}

#[test]
fn never_overwrites() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("a.txt"), "a");
    write(&w.join("b.txt"), "b");
    let err = engine.move_path(&w.join("a.txt"), &w.join("b.txt"), agent()).unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    assert_eq!(fs::read_to_string(w.join("b.txt")).unwrap(), "b");
}

#[test]
fn data_dir_is_protected_even_when_unrestricted() {
    let (tmp, engine) = setup(None);
    let journal = engine.journal_path().to_owned();
    assert!(matches!(engine.trash(&journal, agent()), Err(Error::OutOfScope(_))));
    assert!(matches!(
        engine.trash(&tmp.path().join("data"), agent()),
        Err(Error::OutOfScope(_))
    ));
    // Trashing a folder that contains the data dir is refused too.
    assert!(matches!(engine.trash(tmp.path(), agent()), Err(Error::OutOfScope(_))));
}

#[test]
fn folder_size_counts_nested_files() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    fs::create_dir_all(w.join("x/y")).unwrap();
    write(&w.join("1.bin"), "12345");
    write(&w.join("x/2.bin"), "123");
    write(&w.join("x/y/3.bin"), "1");
    let size = engine.size(&w).unwrap();
    assert_eq!(size.bytes, 9);
    assert_eq!(size.files, 3);
    assert_eq!(size.dirs, 3);
}
