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

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

#[test]
fn rename_batch_swaps_and_undoes_as_one() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("a.txt"), "A");
    write(&w.join("b.txt"), "B");
    let entry = engine
        .rename_batch(
            &[(w.join("a.txt"), "b.txt".into()), (w.join("b.txt"), "a.txt".into())],
            agent(),
        )
        .unwrap();
    assert_eq!(fs::read_to_string(w.join("a.txt")).unwrap(), "B");
    assert_eq!(fs::read_to_string(w.join("b.txt")).unwrap(), "A");
    engine.undo(&entry.id, Actor::Human).unwrap();
    assert_eq!(fs::read_to_string(w.join("a.txt")).unwrap(), "A");
    assert_eq!(names(&w), vec!["a.txt", "b.txt"]);
}

#[test]
fn rename_batch_rejects_collisions_without_touching_anything() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("a.txt"), "A");
    write(&w.join("b.txt"), "B");
    write(&w.join("keep.txt"), "K");
    // Two sources to the same name (case-insensitively).
    let err = engine
        .rename_batch(&[(w.join("a.txt"), "x.txt".into()), (w.join("b.txt"), "X.txt".into())], agent())
        .unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    // Onto a file that is not part of the batch.
    let err = engine.rename_batch(&[(w.join("a.txt"), "keep.txt".into())], agent()).unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    // Names Windows cannot store.
    for bad in ["a/b", "x?.txt", "CON.txt", "trail.", ""] {
        assert!(engine.rename_batch(&[(w.join("a.txt"), bad.into())], agent()).is_err(), "{bad}");
    }
    assert_eq!(names(&w), vec!["a.txt", "b.txt", "keep.txt"]);
}

#[test]
fn rename_batch_allows_case_only_change() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("photo.JPG"), "p");
    engine.rename_batch(&[(w.join("photo.JPG"), "photo.jpg".into())], agent()).unwrap();
    assert_eq!(names(&w), vec!["photo.jpg"]);
}

#[test]
fn search_matches_all_terms_case_insensitively() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    fs::create_dir_all(w.join("deep/er")).unwrap();
    write(&w.join("Report 2026.pdf"), "");
    write(&w.join("deep/er/report-draft-2026.docx"), "");
    write(&w.join("deep/report-2025.docx"), "");
    let cancel = std::sync::atomic::AtomicBool::new(false);
    let r = engine.search(&w, "REPORT 2026", 100, &cancel).unwrap();
    let mut found: Vec<_> = r.hits.iter().map(|h| h.name.clone()).collect();
    found.sort();
    assert_eq!(found, vec!["Report 2026.pdf", "report-draft-2026.docx"]);
    assert!(!r.truncated);
    let r = engine.search(&w, "report", 1, &cancel).unwrap();
    assert_eq!(r.hits.len(), 1);
    assert!(r.truncated);
}

#[test]
fn simultaneous_undo_last_from_two_front_ends_undoes_two_entries() {
    // The GUI and an MCP server (separate engines on one data folder) both
    // ask for "undo the latest" at the same moment. Without the cross-process
    // lock both pick the same entry: one undoes it and the other fails, so
    // two presses undo only one change.
    for round in 0..30 {
        let (tmp, engine) = setup(None);
        for n in 0..2 {
            engine.mkdir(&tmp.path().join(format!("work/d{n}")), agent()).unwrap();
        }
        let data = tmp.path().join("data");
        let barrier = std::sync::Barrier::new(2);
        let ok = std::thread::scope(|s| {
            let hs: Vec<_> = (0..2)
                .map(|_| {
                    let (data, barrier) = (data.clone(), &barrier);
                    s.spawn(move || {
                        let e = Engine::open(&data, Scope::unrestricted()).unwrap();
                        barrier.wait();
                        e.undo_last(Actor::Human).is_ok()
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).filter(|ok| *ok).count()
        });
        assert_eq!(ok, 2, "round {round}: both undos must succeed");
        assert!(!tmp.path().join("work/d0").exists() && !tmp.path().join("work/d1").exists());
    }
}
