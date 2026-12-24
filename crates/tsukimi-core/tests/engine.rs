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

mod transfer {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::sync::Mutex;
    use tsukimi_core::{Conflict, Progress, TransferMode};

    fn run(engine: &Engine, src: &[std::path::PathBuf], dest: &Path, mode: TransferMode, c: Conflict) -> tsukimi_core::TransferOutcome {
        let last = Mutex::new(Progress::default());
        let out = engine
            .transfer(src, dest, mode, &c, agent(), &AtomicBool::new(false), &|p| *last.lock().unwrap() = p.clone())
            .unwrap();
        let p = last.lock().unwrap();
        assert_eq!(p.done_bytes, p.total_bytes);
        out
    }

    #[test]
    fn copy_keeps_both_with_template_and_undoes() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        let d = tmp.path().join("work-secret");
        write(&w.join("a.zip"), "new");
        write(&d.join("a.zip"), "old");
        let out = run(&engine, &[w.join("a.zip")], &d, TransferMode::Copy, Conflict::KeepBoth { template: "{name}_{n}{ext}".into() });
        assert_eq!(out.done, 1);
        assert_eq!(fs::read_to_string(d.join("a_1.zip")).unwrap(), "new");
        assert_eq!(fs::read_to_string(d.join("a.zip")).unwrap(), "old");
        engine.undo(&out.entry.unwrap().id, Actor::Human).unwrap();
        assert_eq!(names(&d), vec!["a.zip"]);
        assert!(w.join("a.zip").exists());
    }

    #[test]
    fn move_replace_trashes_existing_and_undo_restores_both() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        let d = tmp.path().join("work-secret");
        fs::create_dir(w.join("dir")).unwrap();
        write(&w.join("dir/x.txt"), "x");
        write(&d.join("dir"), "a file in the way");
        let out = run(&engine, &[w.join("dir")], &d, TransferMode::Move, Conflict::Replace);
        assert_eq!(out.done, 1);
        assert!(!w.join("dir").exists());
        assert_eq!(fs::read_to_string(d.join("dir/x.txt")).unwrap(), "x");
        engine.undo(&out.entry.unwrap().id, Actor::Human).unwrap();
        assert_eq!(fs::read_to_string(w.join("dir/x.txt")).unwrap(), "x");
        assert_eq!(fs::read_to_string(d.join("dir")).unwrap(), "a file in the way");
    }

    #[test]
    fn skip_and_into_itself_are_reported() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir(w.join("box")).unwrap();
        write(&w.join("f.txt"), "1");
        write(&w.join("box/f.txt"), "2");
        let out = run(&engine, &[w.join("f.txt"), w.join("box")], &w.join("box"), TransferMode::Move, Conflict::Skip);
        assert_eq!(out.done, 0);
        assert_eq!(out.skipped.len(), 1);
        assert_eq!(out.errors.len(), 1);
        assert!(out.entry.is_none());
        assert_eq!(fs::read_to_string(w.join("f.txt")).unwrap(), "1");
    }

    #[test]
    fn copy_into_same_folder_makes_a_numbered_copy() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        write(&w.join("memo.txt"), "m");
        run(&engine, &[w.join("memo.txt")], &w, TransferMode::Copy, Conflict::Skip);
        assert_eq!(names(&w), vec!["memo (1).txt", "memo.txt"]);
    }

    #[test]
    fn cancel_leaves_no_partial_copy() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        let d = tmp.path().join("work-secret");
        fs::write(w.join("big.bin"), vec![7u8; 5 << 20]).unwrap();
        let cancel = AtomicBool::new(false);
        let out = engine
            .transfer(&[w.join("big.bin")], &d, TransferMode::Copy, &Conflict::Skip, agent(), &cancel, &|_| {
                // Cancel as soon as the first progress report arrives.
                cancel.store(true, std::sync::atomic::Ordering::Relaxed);
            })
            .unwrap();
        assert!(out.cancelled);
        assert!(names(&d).is_empty());
    }
}

mod archive {
    use super::*;
    use std::sync::atomic::AtomicBool;

    #[test]
    fn new_file_is_undone_to_trash() {
        let (tmp, engine) = setup(None);
        let p = tmp.path().join("work").join("新規.txt");
        let e = engine.create_file(&p, agent()).unwrap();
        assert!(p.exists());
        assert!(engine.create_file(&p, agent()).is_err());
        engine.undo(&e.id, agent()).unwrap();
        assert!(!p.exists());
    }

    #[test]
    fn compress_then_extract_round_trips() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir_all(w.join("資料").join("sub")).unwrap();
        write(&w.join("資料").join("sub").join("a.txt"), "hello");
        write(&w.join("b.txt"), "world");
        let no = AtomicBool::new(false);
        let z = engine.compress(&[w.join("資料"), w.join("b.txt")], None, agent(), &no, &|_| {}).unwrap();
        assert_eq!(z.output.file_name().unwrap(), "資料.zip");
        // A second zip of the same thing gets a number instead of replacing.
        let z2 = engine.compress(&[w.join("資料")], None, agent(), &no, &|_| {}).unwrap();
        assert_eq!(z2.output.file_name().unwrap(), "資料 (1).zip");

        let x = engine.extract(&z.output, None, agent(), &no, &|_| {}).unwrap();
        let out = tmp.path().join("work").join("資料 (1)");
        assert_eq!(x.output.file_name().unwrap(), "資料 (1)");
        assert_eq!(fs::read_to_string(out.join("資料").join("sub").join("a.txt")).unwrap(), "hello");
        assert_eq!(fs::read_to_string(out.join("b.txt")).unwrap(), "world");

        engine.undo(&x.entry.unwrap().id, agent()).unwrap();
        assert!(!out.exists());
    }

    #[test]
    fn seven_zip_round_trips() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir_all(w.join("写真").join("旅行")).unwrap();
        write(&w.join("写真").join("旅行").join("a.txt"), "hello 7z");
        write(&w.join("写真").join("b.txt"), "second");
        let no = AtomicBool::new(false);
        let z = engine.compress_as(&[w.join("写真")], None, "7z", agent(), &no, &|_| {}).unwrap();
        assert_eq!(z.output.file_name().unwrap(), "写真.7z");
        let x = engine.extract(&z.output, None, agent(), &no, &|_| {}).unwrap();
        assert_eq!(x.output.file_name().unwrap(), "写真 (1)");
        assert_eq!(fs::read_to_string(x.output.join("写真").join("旅行").join("a.txt")).unwrap(), "hello 7z");
        assert_eq!(fs::read_to_string(x.output.join("写真").join("b.txt")).unwrap(), "second");
    }

    #[test]
    fn tar_gz_extracts_and_skips_escaping_entries() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        fs::create_dir_all(&w).unwrap();
        let path = w.join("pack.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(fs::File::create(&path).unwrap(), flate2::Compression::default());
            let mut b = tar::Builder::new(gz);
            let mut add = |name: &[u8], body: &[u8]| {
                let mut h = tar::Header::new_gnu();
                h.set_size(body.len() as u64);
                h.set_mode(0o644);
                h.set_entry_type(tar::EntryType::Regular);
                // Raw name, so "../" can be written as a hostile archive would.
                h.as_old_mut().name[..name.len()].copy_from_slice(name);
                h.set_cksum();
                b.append(&h, body).unwrap();
            };
            add(b"dir/ok.txt", b"fine");
            add(b"../escape.txt", b"bad");
            b.into_inner().unwrap().finish().unwrap();
        }
        let no = AtomicBool::new(false);
        let x = engine.extract(&path, None, agent(), &no, &|_| {}).unwrap();
        assert_eq!(x.output.file_name().unwrap(), "pack");
        assert_eq!(fs::read_to_string(x.output.join("dir").join("ok.txt")).unwrap(), "fine");
        assert_eq!(x.skipped, ["../escape.txt"]);
        assert!(!w.join("escape.txt").exists());
    }

    #[test]
    fn cancelled_compress_leaves_nothing() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        write(&w.join("a.txt"), "x");
        let yes = AtomicBool::new(true);
        let z = engine.compress(&[w.join("a.txt")], None, agent(), &yes, &|_| {}).unwrap();
        assert!(z.cancelled);
        assert!(!w.join("a.zip").exists());
    }

    #[test]
    fn dotfiles_are_hidden() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        write(&w.join(".env"), "x");
        write(&w.join("seen.txt"), "x");
        let list = engine.list(&w).unwrap();
        let hidden: Vec<_> = list.iter().filter(|e| e.hidden).map(|e| e.name.as_str()).collect();
        assert_eq!(hidden, [".env"]);
    }
}

mod redo_and_trash {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use tsukimi_core::{Conflict, TransferMode};

    #[test]
    fn trash_undo_redo_undo() {
        let (tmp, engine) = setup(None);
        let f = tmp.path().join("work").join("a.txt");
        write(&f, "a");
        engine.trash(&f, agent()).unwrap();
        engine.undo_last(agent()).unwrap();
        assert!(f.exists());
        engine.redo_last(agent()).unwrap();
        assert!(!f.exists());
        // Nothing left to redo.
        assert!(engine.redo_last(agent()).is_err());
        // The redo itself can be undone, and that undo redone again.
        engine.undo_last(agent()).unwrap();
        assert!(f.exists());
        engine.redo_last(agent()).unwrap();
        assert!(!f.exists());
    }

    #[test]
    fn redo_walks_back_through_several_undos() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        engine.mkdir(&w.join("one"), agent()).unwrap();
        engine.mkdir(&w.join("two"), agent()).unwrap();
        engine.undo_last(agent()).unwrap();
        engine.undo_last(agent()).unwrap();
        assert!(!w.join("one").exists() && !w.join("two").exists());
        engine.redo_last(agent()).unwrap();
        assert!(w.join("one").exists() && !w.join("two").exists());
        engine.redo_last(agent()).unwrap();
        assert!(w.join("two").exists());
    }

    #[test]
    fn new_change_clears_redo() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        engine.mkdir(&w.join("one"), agent()).unwrap();
        engine.undo_last(agent()).unwrap();
        engine.mkdir(&w.join("other"), agent()).unwrap();
        assert!(engine.redo_last(agent()).is_err());
    }

    #[test]
    fn redo_copy_transfer_restores_copies() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        let d = tmp.path().join("work-secret");
        write(&w.join("a.txt"), "a");
        write(&w.join("b.txt"), "b");
        write(&d.join("a.txt"), "old");
        let no = AtomicBool::new(false);
        engine
            .transfer(&[w.join("a.txt"), w.join("b.txt")], &d, TransferMode::Copy, &Conflict::Replace, agent(), &no, &|_| {})
            .unwrap();
        engine.undo_last(agent()).unwrap();
        assert_eq!(fs::read_to_string(d.join("a.txt")).unwrap(), "old");
        assert!(!d.join("b.txt").exists());
        engine.redo_last(agent()).unwrap();
        assert_eq!(fs::read_to_string(d.join("a.txt")).unwrap(), "a");
        assert_eq!(fs::read_to_string(d.join("b.txt")).unwrap(), "b");
        engine.undo_last(agent()).unwrap();
        assert_eq!(fs::read_to_string(d.join("a.txt")).unwrap(), "old");
    }

    #[test]
    fn trash_screen_restore_and_purge() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        write(&w.join("a.txt"), "a");
        write(&w.join("b.txt"), "b");
        engine.trash(&w.join("a.txt"), agent()).unwrap();
        engine.trash(&w.join("b.txt"), agent()).unwrap();
        let items = engine.trash_list().unwrap();
        assert_eq!(items.len(), 2);
        let a = items.iter().find(|t| t.name == "a.txt").unwrap().id.clone();
        engine.trash_restore(&[a], agent()).unwrap();
        assert!(w.join("a.txt").exists());
        // Restoring through the screen counts as undoing that delete.
        let b_entry = engine.undo_last(agent()).unwrap();
        assert!(w.join("b.txt").exists());
        let _ = b_entry;
        engine.trash(&w.join("b.txt"), agent()).unwrap();
        engine.trash_purge(None, agent()).unwrap();
        assert!(engine.trash_list().unwrap().is_empty());
        assert!(!w.join("b.txt").exists());
    }

    #[test]
    fn permanent_delete_is_not_undoable() {
        let (tmp, engine) = setup(None);
        let w = tmp.path().join("work");
        engine.mkdir(&w.join("keep"), agent()).unwrap();
        write(&w.join("gone.txt"), "x");
        engine.delete_permanently(&[w.join("gone.txt")], agent()).unwrap();
        assert!(!w.join("gone.txt").exists());
        // Ctrl+Z skips the delete and undoes the change before it.
        engine.undo_last(agent()).unwrap();
        assert!(!w.join("keep").exists());
    }
}

#[test]
fn peek_text_reads_utf8_and_shift_jis() {
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    fs::write(w.join("u.txt"), "こんにちは").unwrap();
    let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("こんにちは");
    fs::write(w.join("s.txt"), &sjis).unwrap();
    fs::write(w.join("b.bin"), [0u8, 1, 2, 3]).unwrap();
    let u = engine.peek_text(&w.join("u.txt"), 1000).unwrap();
    assert_eq!((u.text.as_str(), u.encoding), ("こんにちは", "UTF-8"));
    let s = engine.peek_text(&w.join("s.txt"), 1000).unwrap();
    assert_eq!((s.text.as_str(), s.encoding), ("こんにちは", "Shift_JIS"));
    assert!(engine.peek_text(&w.join("b.bin"), 1000).unwrap().binary);
    // Cut inside a 3-byte character: still UTF-8, just shorter.
    let cut = engine.peek_text(&w.join("u.txt"), 4).unwrap();
    assert_eq!((cut.text.as_str(), cut.encoding, cut.truncated), ("こ", "UTF-8", true));
}

#[test]
fn search_filters_by_ext_size_and_content() {
    use std::sync::atomic::AtomicBool;
    let (tmp, engine) = setup(None);
    let w = tmp.path().join("work");
    fs::create_dir(w.join("sub")).unwrap();
    fs::write(w.join("sub").join("notes.txt"), "月見 の メモ").unwrap();
    fs::write(w.join("other.txt"), "nothing here").unwrap();
    fs::write(w.join("big.bin"), vec![1u8; 3 << 20]).unwrap();
    let (sjis, _, _) = encoding_rs::SHIFT_JIS.encode("月見だんご");
    fs::write(w.join("old.txt"), &sjis).unwrap();
    let no = AtomicBool::new(false);
    let names = |q: &str| {
        let mut v: Vec<String> = engine.search(&w, q, 100, &no).unwrap().hits.into_iter().map(|h| h.name).collect();
        v.sort();
        v
    };
    assert_eq!(names("content:月見"), ["notes.txt", "old.txt"]);
    assert_eq!(names("ext:txt -other"), ["notes.txt", "old.txt"]);
    assert_eq!(names("size:>1MB"), ["big.bin"]);
    assert_eq!(names("type:folder"), ["sub"]);
    assert_eq!(names("modified:today ext:bin"), ["big.bin"]);
    assert!(names("modified:<2000-01-01").is_empty());
}

/// A copy writes under a temporary name and leaves no trace of it.
#[test]
fn transfer_leaves_no_part_files() {
    use std::sync::atomic::AtomicBool;
    use tsukimi_core::{Conflict, TransferMode};
    let (tmp, engine) = setup(None);
    let src = tmp.path().join("work").join("a");
    fs::create_dir(&src).unwrap();
    write(&src.join("x.txt"), "hello");
    let dest = tmp.path().join("work-secret");
    let out = engine
        .transfer(std::slice::from_ref(&src), &dest, TransferMode::Copy, &Conflict::Skip, agent(), &AtomicBool::new(false), &|_| {})
        .unwrap();
    assert_eq!(out.done, 1);
    let names: Vec<_> = fs::read_dir(dest.join("a")).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    assert_eq!(names, vec!["x.txt".to_string()]);
    assert_eq!(fs::read_to_string(dest.join("a").join("x.txt")).unwrap(), "hello");
}
