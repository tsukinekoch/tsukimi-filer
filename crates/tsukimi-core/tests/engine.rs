use std::fs;
use std::path::Path;

use tempfile::TempDir;
use tsukimi_core::{Actor, Engine, Error, Op, Scope};

fn agent() -> Actor {
    Actor::Agent {
        name: "test".into(),
    }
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
    std::os::unix::fs::symlink(tmp.path().join("work-secret"), tmp.path().join("work/link"))
        .unwrap();
    let err = engine
        .stat(&tmp.path().join("work/link/key.txt"))
        .unwrap_err();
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
    assert!(matches!(
        engine.undo(&entry.id, Actor::Human),
        Err(Error::NotUndoable(_))
    ));
}

#[test]
fn move_copy_mkdir_undo_last_in_reverse_order() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("a.txt"), "a");
    engine.mkdir(&w.join("sub"), agent()).unwrap();
    engine
        .move_path(&w.join("a.txt"), &w.join("sub/a.txt"), agent())
        .unwrap();
    engine
        .copy(&w.join("sub"), &w.join("sub2"), agent())
        .unwrap();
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
    let err = engine
        .move_path(&w.join("a.txt"), &w.join("b.txt"), agent())
        .unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    assert_eq!(fs::read_to_string(w.join("b.txt")).unwrap(), "b");
}

#[test]
fn data_dir_is_protected_even_when_unrestricted() {
    let (tmp, engine) = setup(None);
    let journal = engine.journal_path().to_owned();
    assert!(matches!(
        engine.trash(&journal, agent()),
        Err(Error::OutOfScope(_))
    ));
    assert!(matches!(
        engine.trash(&tmp.path().join("data"), agent()),
        Err(Error::OutOfScope(_))
    ));
    // Trashing a folder that contains the data dir is refused too.
    assert!(matches!(
        engine.trash(tmp.path(), agent()),
        Err(Error::OutOfScope(_))
    ));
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
            &[
                (w.join("a.txt"), "b.txt".into()),
                (w.join("b.txt"), "a.txt".into()),
            ],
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
        .rename_batch(
            &[
                (w.join("a.txt"), "x.txt".into()),
                (w.join("b.txt"), "X.txt".into()),
            ],
            agent(),
        )
        .unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    // Onto a file that is not part of the batch.
    let err = engine
        .rename_batch(&[(w.join("a.txt"), "keep.txt".into())], agent())
        .unwrap_err();
    assert!(matches!(err, Error::AlreadyExists(_)));
    // Names Windows cannot store.
    for bad in ["a/b", "x?.txt", "CON.txt", "trail.", ""] {
        assert!(
            engine
                .rename_batch(&[(w.join("a.txt"), bad.into())], agent())
                .is_err(),
            "{bad}"
        );
    }
    assert_eq!(names(&w), vec!["a.txt", "b.txt", "keep.txt"]);
}

#[test]
fn rename_batch_allows_case_only_change() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    write(&w.join("photo.JPG"), "p");
    engine
        .rename_batch(&[(w.join("photo.JPG"), "photo.jpg".into())], agent())
        .unwrap();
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
            engine
                .mkdir(&tmp.path().join(format!("work/d{n}")), agent())
                .unwrap();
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
            hs.into_iter()
                .map(|h| h.join().unwrap())
                .filter(|ok| *ok)
                .count()
        });
        assert_eq!(ok, 2, "round {round}: both undos must succeed");
        assert!(!tmp.path().join("work/d0").exists() && !tmp.path().join("work/d1").exists());
    }
}

mod transfer {
    use super::*;
    use tsukimi_core::{TransferItem, TransferMode};

    fn item(from: &Path, to: &Path, replace: bool) -> TransferItem {
        TransferItem {
            from: from.into(),
            to: to.into(),
            replace,
        }
    }

    #[test]
    fn paste_of_several_files_undoes_in_one_step() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir(w.join("dest")).unwrap();
        write(&w.join("a.txt"), "a");
        write(&w.join("b.txt"), "b");
        let r = engine
            .transfer(
                TransferMode::Move,
                &[
                    item(&w.join("a.txt"), &w.join("dest/a.txt"), false),
                    item(&w.join("b.txt"), &w.join("dest/b.txt"), false),
                ],
                Actor::Human,
            )
            .unwrap();
        assert_eq!((r.done, r.failed.len()), (2, 0));
        assert!(w.join("dest/a.txt").exists() && w.join("dest/b.txt").exists());
        engine.undo_last(Actor::Human).unwrap();
        assert!(
            w.join("a.txt").exists() && w.join("b.txt").exists(),
            "one undo brings both back"
        );
        assert!(!w.join("dest/a.txt").exists());
    }

    #[test]
    fn replace_sends_the_old_file_to_the_trash_and_undo_brings_it_back() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir(w.join("dest")).unwrap();
        write(&w.join("a.txt"), "new");
        write(&w.join("dest/a.txt"), "old");
        let r = engine
            .transfer(
                TransferMode::Copy,
                &[item(&w.join("a.txt"), &w.join("dest/a.txt"), true)],
                Actor::Human,
            )
            .unwrap();
        assert_eq!(r.done, 1);
        assert_eq!(fs::read_to_string(w.join("dest/a.txt")).unwrap(), "new");
        engine.undo_last(Actor::Human).unwrap();
        assert_eq!(fs::read_to_string(w.join("dest/a.txt")).unwrap(), "old");
    }

    #[test]
    fn a_taken_name_without_replace_fails_alone() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir(w.join("dest")).unwrap();
        write(&w.join("a.txt"), "a");
        write(&w.join("b.txt"), "b");
        write(&w.join("dest/a.txt"), "keep");
        let r = engine
            .transfer(
                TransferMode::Copy,
                &[
                    item(&w.join("a.txt"), &w.join("dest/a.txt"), false),
                    item(&w.join("b.txt"), &w.join("dest/b.txt"), false),
                ],
                Actor::Human,
            )
            .unwrap();
        assert_eq!((r.done, r.failed.len()), (1, 1));
        assert_eq!(fs::read_to_string(w.join("dest/a.txt")).unwrap(), "keep");
        assert!(w.join("dest/b.txt").exists());
    }

    #[test]
    fn a_folder_cannot_go_inside_itself() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir_all(w.join("f/sub")).unwrap();
        for mode in [TransferMode::Copy, TransferMode::Move] {
            let r = engine
                .transfer(
                    mode,
                    &[item(&w.join("f"), &w.join("f/sub/f"), false)],
                    Actor::Human,
                )
                .unwrap();
            assert_eq!(r.done, 0);
            assert!(r.failed[0].error.contains("inside itself"));
            assert!(r.entry.is_none());
        }
        assert!(!w.join("f/sub/f").exists());
    }

    #[test]
    fn copying_a_folder_copies_its_contents() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir_all(w.join("f/sub")).unwrap();
        write(&w.join("f/sub/x.txt"), "x");
        engine
            .transfer(
                TransferMode::Copy,
                &[item(&w.join("f"), &w.join("g"), false)],
                Actor::Human,
            )
            .unwrap();
        assert_eq!(fs::read_to_string(w.join("g/sub/x.txt")).unwrap(), "x");
        assert!(w.join("f/sub/x.txt").exists());
    }

    #[test]
    fn transfer_respects_the_scope() {
        let (tmp, engine) = setup(Some("work"));
        let w = tmp.path().join("work");
        write(&w.join("a.txt"), "a");
        let r = engine
            .transfer(
                TransferMode::Move,
                &[item(
                    &w.join("a.txt"),
                    &tmp.path().join("work-secret/a.txt"),
                    false,
                )],
                agent(),
            )
            .unwrap();
        assert_eq!(r.done, 0);
        assert!(w.join("a.txt").exists());
    }
}

mod search_filter {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use tsukimi_core::SearchFilter;

    fn names(engine: &Engine, root: &Path, q: &str, f: &SearchFilter) -> Vec<String> {
        let mut v: Vec<_> = engine
            .search_with(root, q, f, 100, &AtomicBool::new(false))
            .unwrap()
            .hits
            .into_iter()
            .map(|h| h.name)
            .collect();
        v.sort();
        v
    }

    #[test]
    fn type_size_and_content_filters() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir(w.join("図面")).unwrap();
        write(&w.join("図面/平面図.dwg"), "x");
        write(&w.join("図面/立面図.dwg"), &"x".repeat(2000));
        write(&w.join("KY.txt"), "危険予知: 高所作業");
        write(&w.join("memo.txt"), "nothing here");
        let dwg = SearchFilter {
            exts: vec!["dwg".into()],
            ..Default::default()
        };
        assert_eq!(
            names(&engine, &w, "", &dwg),
            ["平面図.dwg", "立面図.dwg"],
            "a type alone is enough to search"
        );
        assert_eq!(names(&engine, &w, "平面", &dwg), ["平面図.dwg"]);
        let big = SearchFilter {
            min_size: Some(1000),
            ..Default::default()
        };
        assert_eq!(names(&engine, &w, "", &big), ["立面図.dwg"]);
        let content = SearchFilter {
            content: true,
            ..Default::default()
        };
        assert_eq!(names(&engine, &w, "高所", &content), ["KY.txt"]);
        assert!(
            names(&engine, &w, "高所", &SearchFilter::default()).is_empty(),
            "contents are only read when asked"
        );
        assert!(
            names(&engine, &w, "", &SearchFilter::default()).is_empty(),
            "nothing typed, nothing to narrow: no hits"
        );
    }

    #[test]
    fn content_search_reads_shift_jis() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        // "工程表" in Shift_JIS.
        fs::write(
            w.join("old.csv"),
            [0x8D, 0x48, 0x92, 0xF6, 0x95, 0x5C, b',', b'1'],
        )
        .unwrap();
        let content = SearchFilter {
            content: true,
            ..Default::default()
        };
        assert_eq!(names(&engine, &w, "工程", &content), ["old.csv"]);
    }

    #[test]
    fn modified_after_filter() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        write(&w.join("new.txt"), "n");
        let future = SearchFilter {
            modified_after_ms: Some(u64::MAX / 2),
            ..Default::default()
        };
        assert!(names(&engine, &w, "", &future).is_empty());
        let past = SearchFilter {
            modified_after_ms: Some(0),
            ..Default::default()
        };
        assert_eq!(names(&engine, &w, "new", &past), ["new.txt"]);
    }
}

mod mkdir_tree {
    use super::*;

    #[test]
    fn makes_the_tree_and_undoes_in_one_step() {
        let (tmp, engine) = setup(None);
        let base = tmp.path().join("work/現場B");
        let inner = [
            "01_図面/元データ".to_string(),
            "01_図面".into(),
            "02_写真".into(),
        ];
        engine.mkdir_tree(&base, &inner, Actor::Human).unwrap();
        assert!(base.join("01_図面/元データ").is_dir() && base.join("02_写真").is_dir());
        engine.undo_last(Actor::Human).unwrap();
        assert!(!base.exists());
    }

    #[test]
    fn refuses_paths_that_leave_the_folder() {
        let (tmp, engine) = setup(None);
        let base = tmp.path().join("work/x");
        for bad in ["../escape", "/abs", ""] {
            assert!(
                engine
                    .mkdir_tree(&base, &[bad.to_string()], Actor::Human)
                    .is_err(),
                "{bad}"
            );
        }
        assert!(!base.exists(), "nothing is left behind");
    }

    #[test]
    fn a_taken_name_makes_nothing() {
        let (tmp, engine) = setup(None);
        let base = tmp.path().join("work/y");
        fs::create_dir(&base).unwrap();
        assert!(engine
            .mkdir_tree(&base, &["a".to_string()], Actor::Human)
            .is_err());
        assert!(!base.join("a").exists());
    }
}

mod compare {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use tsukimi_core::DiffKind;

    #[test]
    fn finds_one_sided_and_changed_files() {
        let (tmp, engine) = setup(None);
        let (a, b) = (tmp.path().join("work/a"), tmp.path().join("work/b"));
        for d in [&a, &b] {
            fs::create_dir_all(d.join("図面")).unwrap();
            write(&d.join("same.txt"), "x");
        }
        // Same content written at slightly different moments still counts as the same.
        write(&a.join("図面/平面図.dwg"), "old");
        write(&b.join("図面/平面図.dwg"), "newer");
        write(&a.join("only-a.txt"), "a");
        fs::create_dir(b.join("写真")).unwrap();
        write(&b.join("写真/1.jpg"), "j");
        let c = engine
            .compare(&a, &b, 100, &AtomicBool::new(false))
            .unwrap();
        let mut got: Vec<_> = c.diffs.iter().map(|d| (d.rel.as_str(), d.kind)).collect();
        got.sort();
        assert_eq!(
            got,
            [
                ("only-a.txt", DiffKind::OnlyLeft),
                ("写真", DiffKind::OnlyRight),
                ("図面/平面図.dwg", DiffKind::Differs),
            ]
        );
        assert_eq!(c.same, 1);
        assert!(!c.truncated);
    }

    #[test]
    fn stops_at_the_limit() {
        let (tmp, engine) = setup(None);
        let (a, b) = (tmp.path().join("work/a"), tmp.path().join("work/b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        for i in 0..5 {
            write(&a.join(format!("{i}.txt")), "x");
        }
        let c = engine.compare(&a, &b, 3, &AtomicBool::new(false)).unwrap();
        assert_eq!(c.diffs.len(), 3);
        assert!(c.truncated);
    }
}
