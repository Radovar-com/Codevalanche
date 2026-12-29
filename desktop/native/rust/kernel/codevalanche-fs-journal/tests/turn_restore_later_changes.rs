//! After an Undo cut off by a crash: what the person did to folders and moved files meanwhile.
use std::{fs, path::{Path, PathBuf}, panic::{catch_unwind, AssertUnwindSafe}};
use codevalanche_fs_journal::turn::{TurnObserver, TurnStatus, TurnStore};
struct F(PathBuf);
impl F {
    fn new(l: &str) -> Self { let b = std::env::temp_dir().join(format!("rev-undo-{l}-{}", std::process::id())); let _ = fs::remove_dir_all(&b); fs::create_dir_all(b.join("p")).unwrap(); Self(b) }
    fn at(&self, p: &str) -> PathBuf { self.0.join("p").join(p) }
    fn store(&self) -> TurnStore { TurnStore::open(&self.0.join("p"), &self.0.join("s")).unwrap() }
    fn text(&self, p: &str) -> Option<String> { fs::read_to_string(self.at(p)).ok() }
    fn crash(&self, at: String, act: impl Fn(&TurnStore)) -> bool {
        let mut s = self.store();
        s.set_observer(Some(TurnObserver::new(move |p| assert!(p != at, "crash"))));
        catch_unwind(AssertUnwindSafe(|| act(&s))).is_err()
    }
}
impl Drop for F { fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); } }
fn nested(l: &str) -> F {
    let f = F::new(l);
    fs::create_dir_all(f.at("src/in")).unwrap();
    fs::write(f.at("src/a.txt"), "vechi a").unwrap();
    fs::write(f.at("src/in/b.txt"), "vechi b").unwrap();
    fs::write(f.at("z.txt"), "vechi z").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::write(f.at("src/a.txt"), "nou a").unwrap();
    fs::write(f.at("src/in/b.txt"), "nou b").unwrap();
    fs::write(f.at("z.txt"), "nou z").unwrap();
    s.finish("turn", 2).unwrap(); f
}
fn undo(s: &TurnStore) { s.undo("turn", 3).unwrap(); }
#[test] fn folder_deleted_after() {
    let f = nested("del"); assert!(f.crash("restore:intent-durable".into(), undo));
    fs::remove_dir_all(f.at("src")).unwrap();
    f.store().begin("next", 4).expect("project blocked");
    assert_eq!(f.text("z.txt").as_deref(), Some("vechi z"));
}
#[test] fn folder_renamed_after() {
    let f = nested("ren"); assert!(f.crash("restore:remove:z.txt".into(), undo));
    fs::rename(f.at("src"), f.at("sursa")).unwrap();
    f.store().begin("next", 4).expect("project blocked");
    assert_eq!(f.text("sursa/a.txt").as_deref(), Some("nou a"));
}
#[test] fn folder_became_file_after() {
    let f = nested("file"); assert!(f.crash("restore:intent-durable".into(), undo));
    fs::remove_dir_all(f.at("src")).unwrap(); fs::write(f.at("src"), "om").unwrap();
    f.store().begin("next", 4).expect("project blocked");
    assert_eq!(f.text("src").as_deref(), Some("om"));
}
#[cfg(unix)]
#[test] fn folder_became_link_after() {
    let f = nested("link"); assert!(f.crash("restore:intent-durable".into(), undo));
    fs::rename(f.at("src"), f.0.join("afara")).unwrap();
    std::os::unix::fs::symlink(f.0.join("afara"), f.at("src")).unwrap();
    let r = f.store().begin("next", 4);
    assert_eq!(fs::read_to_string(f.0.join("afara/a.txt")).unwrap(), "nou a", "wrote through a link");
    r.expect("project blocked");
}
#[test] fn file_deleted_by_hand_under_edit_twice_crashed() {
    // crash, edit, crash again at every point of the recovery, end.
    for at in ["restore:remove:src/a.txt", "restore:publish:src/a.txt", "restore:publish:z.txt", "restore:manifest-durable"] {
        let f = nested("twice"); assert!(f.crash("restore:remove:z.txt".into(), undo));
        fs::write(f.at("src/in/b.txt"), "om").unwrap();
        let named = at.replace('/', std::path::MAIN_SEPARATOR_STR); // the crash points carry the path as the system writes it
        assert!(f.crash(named, |s| { s.begin("next", 4).unwrap(); }), "{at}");
        fs::write(f.at("z.txt"), "om z").unwrap();
        f.store().begin("next2", 5).unwrap();
        assert_eq!(f.text("src/in/b.txt").as_deref(), Some("om"), "{at}");
        assert_eq!(f.text("z.txt").as_deref(), Some("om z"), "{at}");
        assert_eq!(f.text("src/a.txt").as_deref(), Some("vechi a"), "{at}");
        let r = f.store().record("turn").unwrap().unwrap();
        eprintln!("{at}: {:?} {:?}", r.status, r.undone_selection);
        assert_eq!(r.status, TurnStatus::Undone);
        assert!(!r.undone_selection.is_empty() && !r.undone_selection.contains(Path::new("src/in/b.txt")), "{at}: record says all went back");
    }
}
#[test] fn renamed_file_recreated_after() {
    let f = F::new("mv"); fs::write(f.at("nota.txt"), "continutul omului").unwrap(); fs::write(f.at("x"), "1").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::rename(f.at("nota.txt"), f.at("mutat.txt")).unwrap(); fs::write(f.at("x"), "2").unwrap();
    let r = s.finish("turn", 2).unwrap(); eprintln!("{:?}", r.changes);
    assert!(f.crash("restore:intent-durable".into(), undo));
    fs::write(f.at("nota.txt"), "alt text scris de om").unwrap();
    f.store().begin("next", 4).unwrap();
    assert_eq!(f.text("nota.txt").as_deref(), Some("alt text scris de om"));
    assert_eq!(f.text("mutat.txt").as_deref(), Some("continutul omului"), "the moved file's content is nowhere on disk");
}
/// Moved into a new folder; both names already gone when the app died.
#[test] fn renamed_into_new_folder_recreated_after_removal() {
    let f = F::new("mv2"); fs::write(f.at("nota.txt"), "continutul omului").unwrap(); fs::write(f.at("x"), "1").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::create_dir(f.at("docs")).unwrap(); fs::rename(f.at("nota.txt"), f.at("docs/nota.txt")).unwrap(); fs::write(f.at("x"), "2").unwrap();
    s.finish("turn", 2).unwrap();
    assert!(f.crash("restore:remove:docs".into(), undo));
    assert!(!f.at("docs").exists());
    fs::write(f.at("nota.txt"), "alt text scris de om").unwrap();
    f.store().begin("next", 4).unwrap();
    assert_eq!(f.text("nota.txt").as_deref(), Some("alt text scris de om"));
    assert_eq!(f.text("docs/nota.txt").as_deref(), Some("continutul omului"));
    assert_eq!(f.text("x").as_deref(), Some("1"));
    let r = f.store().record("turn").unwrap().unwrap();
    assert_eq!((r.status, r.undone_selection.into_iter().collect::<Vec<_>>()), (TurnStatus::Undone, vec![PathBuf::from("x")]));
}
#[test]
fn a_move_survives_when_the_old_folder_is_now_a_file_during_undo_recovery() {
    for stop in ["restore:intent-durable", "restore:remove:moved.txt"] {
        let f = F::new("move-parent");
        fs::create_dir(f.at("drafts")).unwrap();
        fs::write(f.at("drafts/note.txt"), "original\r\n").unwrap();
        fs::write(f.at("other.txt"), "before").unwrap();
        let s = f.store();
        s.begin("turn", 1).unwrap();
        fs::rename(f.at("drafts/note.txt"), f.at("moved.txt")).unwrap();
        fs::remove_dir(f.at("drafts")).unwrap();
        fs::write(f.at("other.txt"), "after").unwrap();
        let turn = s.finish("turn", 2).unwrap();
        assert!(turn.changes.iter().any(|c| c.from_path.as_deref() == Some(Path::new("drafts/note.txt"))));

        assert!(f.crash(stop.into(), undo));
        assert!(s.restore_pending("turn").unwrap());
        assert_eq!(f.at("moved.txt").exists(), stop == "restore:intent-durable");
        fs::write(f.at("drafts"), "later save").unwrap();
        let reopened = f.store();
        reopened.settle_interrupted_restore(4).unwrap();
        assert_eq!(f.text("drafts").as_deref(), Some("later save"));
        assert_eq!(f.text("moved.txt").as_deref(), Some("original\r\n"), "{stop}");
        assert_eq!(f.text("other.txt").as_deref(), Some("before"));
        let record = reopened.record("turn").unwrap().unwrap();
        assert_eq!(record.undone_selection.into_iter().collect::<Vec<_>>(), [PathBuf::from("other.txt")]);
        reopened.redo("turn", 5).unwrap();
        assert_eq!(f.text("other.txt").as_deref(), Some("after"));
        assert_eq!(f.text("drafts").as_deref(), Some("later save"));
        assert_eq!(f.text("moved.txt").as_deref(), Some("original\r\n"));
    }
}
#[test] fn redo_of_a_move_onto_a_later_file() {
    let f = F::new("mv3"); fs::write(f.at("nota.txt"), "continutul omului").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::rename(f.at("nota.txt"), f.at("mutat.txt")).unwrap(); s.finish("turn", 2).unwrap(); s.undo("turn", 3).unwrap(); drop(s);
    assert!(f.crash("restore:intent-durable".into(), |s| { s.redo("turn", 4).unwrap(); }));
    fs::write(f.at("mutat.txt"), "om").unwrap();
    f.store().begin("next", 5).unwrap();
    assert_eq!((f.text("mutat.txt").unwrap(), f.text("nota.txt")), ("om".into(), Some("continutul omului".into())));
}
#[test] fn interrupted_turn_restore_also_keeps_edits() {
    let f = F::new("int"); for n in ["a","b","c"] { fs::write(f.at(n), "vechi").unwrap(); }
    f.store().begin_with_owner("turn", 1, 999_999_9).unwrap();
    for n in ["a","b","c"] { fs::write(f.at(n), "nou").unwrap(); }
    assert!(f.crash("restore:remove:b".into(), |s| { s.recover(2).unwrap(); }));
    fs::write(f.at("a"), "om").unwrap();
    f.store().recover(3).unwrap();
    assert_eq!((f.text("a").unwrap(), f.text("b").unwrap(), f.text("c").unwrap()), ("om".into(), "vechi".into(), "vechi".into()));
    f.store().begin("next", 4).unwrap();
}

#[test]
fn a_new_save_between_removal_and_publication_survives_undo_and_redo() {
    for redo in [false, true] {
        let f = F::new(if redo { "save-redo" } else { "save-undo" });
        let path = f.at("note");
        fs::write(&path, "before").unwrap();
        let mut s = f.store();
        s.begin("turn", 1).unwrap();
        fs::write(&path, "agent").unwrap();
        s.finish("turn", 2).unwrap();
        if redo { s.undo("turn", 3).unwrap(); }
        s.set_observer(Some(TurnObserver::new(move |point| {
            if point == "restore:remove:note" { fs::write(&path, "human").unwrap(); }
        })));
        if redo {
            assert_eq!(s.redo("turn", 4).unwrap().changed_meanwhile, [PathBuf::from("note")]);
        } else {
            assert!(s.undo("turn", 4).is_err(), "nothing went back");
        }
        assert_eq!(f.text("note").as_deref(), Some("human"));
        drop(s);
        f.store().settle_interrupted_restore(5).unwrap();
        assert_eq!(f.text("note").as_deref(), Some("human"));
    }
}

#[test]
fn a_save_while_the_replacement_is_being_staged_wins() {
    use codevalanche_fs_journal::io_scope::{Observer, Scope};
    struct Editor;
    impl Observer for Editor {
        fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, n: usize,
            op: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> { op(n) }
        fn operation(&self, _: &str, _: &'static str) {}
        fn replaced(&self, _: &Path) {}
        fn stage(&self, _: &Path, target: &Path) {
            if target.ends_with("note") { fs::write(target, "human").unwrap(); }
        }
    }
    let f = F::new("save-staging");
    fs::write(f.at("note"), "before").unwrap();
    let s = f.store();
    s.begin("turn", 1).unwrap();
    fs::write(f.at("note"), "agent").unwrap();
    s.finish("turn", 2).unwrap();
    let scope = Scope::new(std::sync::Arc::new(Editor), "turn");
    assert!(Scope::run(Some(scope), || s.undo("turn", 3)).is_err());
    assert_eq!(f.text("note").as_deref(), Some("human"));
    s.settle_interrupted_restore(4).unwrap();
    assert_eq!(f.text("note").as_deref(), Some("human"));
}

#[test]
fn a_save_to_another_file_during_the_removal_pass_is_not_discarded() {
    let f = F::new("remove-race");
    for name in ["a", "z"] { fs::write(f.at(name), "before").unwrap(); }
    let mut store = f.store();
    store.begin("turn", 1).unwrap();
    for name in ["a", "z"] { fs::write(f.at(name), "agent").unwrap(); }
    store.finish("turn", 2).unwrap();
    let path = f.at("a");
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point == "restore:remove:z" { fs::write(&path, "human").unwrap(); }
    })));
    assert_eq!(store.undo("turn", 3).unwrap().changed_meanwhile, [PathBuf::from("a")]);
    assert_eq!(f.text("a").as_deref(), Some("human"));
    drop(store);
    f.store().settle_interrupted_restore(4).unwrap();
    assert_eq!(f.text("a").as_deref(), Some("human"));
    assert_eq!(f.text("z").as_deref(), Some("before"));
}

#[cfg(windows)]
#[test]
fn the_handle_being_disposed_is_the_one_whose_bytes_were_verified() {
    let f = F::new("remove-handle");
    let file = f.at("note");
    fs::write(&file, "before").unwrap();
    let mut store = f.store();
    store.begin("turn", 1).unwrap();
    fs::write(&file, "agent").unwrap();
    store.finish("turn", 2).unwrap();
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point == "restore:claim:note" {
            fs::write(&file, "human").unwrap();
        }
    })));
    assert!(store.undo("turn", 3).is_err());
    assert_eq!(f.text("note").as_deref(), Some("human"));
    drop(store);
    f.store().settle_interrupted_restore(4).unwrap();
    assert_eq!(f.text("note").as_deref(), Some("human"));
}

#[cfg(windows)]
#[test]
fn an_open_editor_can_finish_its_save_without_undo_removing_the_file() {
    let f = F::new("open-writer");
    let file = f.at("note");
    fs::write(&file, "before").unwrap();
    let store = f.store();
    store.begin("turn", 1).unwrap();
    fs::write(&file, "agent").unwrap();
    store.finish("turn", 2).unwrap();
    let mut editor = fs::OpenOptions::new().write(true).open(&file).unwrap();
    assert!(store.undo("turn", 3).is_err());
    std::io::Write::write_all(&mut editor, b"human").unwrap();
    drop(editor);
    store.settle_interrupted_restore(4).unwrap();
    assert_eq!(f.text("note").as_deref(), Some("human"));
}

#[cfg(windows)]
#[test]
fn an_open_reader_cannot_leave_a_committed_undo_with_a_name_still_pending_deletion() {
    for existing in [false, true] {
        let f = F::new("reader");
        let p = f.at("note");
        let s = f.store();
        if existing { fs::write(&p, "original").unwrap(); }
        s.begin("turn", 1).unwrap();
        fs::write(&p, "created").unwrap();
        s.finish("turn", 2).unwrap();
        let reader = fs::File::open(&p).unwrap();
        if s.undo("turn", 3).is_ok() {
            if existing {
                assert_eq!(fs::read(&p).unwrap(), b"original");
            } else {
                assert_eq!(fs::symlink_metadata(&p).unwrap_err().kind(), std::io::ErrorKind::NotFound);
            }
        } else {
            assert!(s.restore_pending("turn").unwrap());
        }
        drop(reader);
        s.settle_interrupted_restore(4).unwrap();
        assert_eq!(s.record("turn").unwrap().unwrap().status, TurnStatus::Undone);
        assert_eq!(f.text("note").as_deref(), existing.then_some("original"));
    }
}

/// The other files of the turn are not left missing until the next request.
#[test]
fn a_save_during_undo_leaves_no_other_file_missing() {
    for save_at in ["restore:remove:m", "restore:remove:a"] {
        let f = F::new("rest-finished");
        for name in ["a", "m", "z"] { fs::write(f.at(name), "before").unwrap(); }
        let mut store = f.store();
        store.begin("turn", 1).unwrap();
        for name in ["a", "m", "z"] { fs::write(f.at(name), "agent").unwrap(); }
        store.finish("turn", 2).unwrap();
        let path = f.at("m");
        store.set_observer(Some(TurnObserver::new(move |point| {
            if point == save_at { fs::write(&path, "human").unwrap(); }
        })));
        assert_eq!(store.undo("turn", 3).unwrap().changed_meanwhile, [PathBuf::from("m")], "{save_at}");
        let now = ["a", "m", "z"].map(|name| f.text(name).unwrap_or_else(|| "missing".into()));
        assert_eq!(now, ["before", "human", "before"], "{save_at}");
        assert!(!store.restore_pending("turn").unwrap(), "{save_at}");
        let record = store.record("turn").unwrap().unwrap();
        assert_eq!(record.status, TurnStatus::Undone, "{save_at}");
        assert_eq!(record.undone_selection.into_iter().collect::<Vec<_>>(), [PathBuf::from("a"), PathBuf::from("z")], "{save_at}");
        // Redo takes back only those, and never the person's file.
        store.set_observer(None);
        assert!(store.redo("turn", 4).unwrap().changed_meanwhile.is_empty(), "{save_at}");
        assert_eq!(["a", "m", "z"].map(|name| f.text(name).unwrap()), ["agent", "human", "agent"], "{save_at}");
    }
}

/// Both names are the same file where case does not count: it must not vanish.
#[test]
fn a_name_changed_only_in_case_is_kept_by_the_recovery() {
    let f = F::new("case");
    fs::write(f.at("Note.txt"), "text").unwrap();
    f.store().begin_with_owner("turn", 1, 999_999_9).unwrap();
    fs::rename(f.at("Note.txt"), f.at("note.txt")).unwrap();
    f.store().recover(2).unwrap();
    assert_eq!(f.text("Note.txt").as_deref(), Some("text"));
}

/// A new file of the person's in a folder the turn made: the folder stays, and the rest goes back now.
#[test]
fn a_new_file_in_a_folder_of_the_turn_during_undo_leaves_no_other_file_missing() {
    let f = F::new("new-in-folder");
    fs::write(f.at("z"), "before").unwrap();
    let mut store = f.store();
    store.begin("turn", 1).unwrap();
    fs::write(f.at("z"), "agent").unwrap();
    fs::create_dir(f.at("made")).unwrap();
    fs::write(f.at("made/agent"), "agent").unwrap();
    store.finish("turn", 2).unwrap();
    let mine = f.at("made/mine");
    store.set_observer(Some(TurnObserver::new(move |point| {
        if point.starts_with("restore:remove:made") && point.ends_with("agent") { fs::write(&mine, "human").unwrap(); }
    })));
    let answer = store.undo("turn", 3).map(|turn| turn.changed_meanwhile);
    assert_eq!((f.text("z").as_deref(), f.text("made/mine").as_deref(), f.text("made/agent")), (Some("before"), Some("human"), None), "{answer:?}");
    assert_eq!(answer.unwrap(), Vec::<PathBuf>::new());
    assert!(!store.restore_pending("turn").unwrap());
}
/// Every file of the project, by the names its folders give, with its text.
fn held(f: &F) -> Vec<(String, String)> {
    fn walk(dir: &Path, name: &str, out: &mut Vec<(String, String)>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let name = format!("{name}{}", entry.file_name().to_string_lossy());
            if entry.path().is_dir() { walk(&entry.path(), &format!("{name}/"), out) } else { out.push((name, fs::read_to_string(entry.path()).unwrap())) }
        }
    }
    let mut out = Vec::new(); walk(&f.0.join("p"), "", &mut out); out.sort(); out
}
fn texts(f: &F) -> Vec<String> { let mut t: Vec<_> = held(f).into_iter().map(|(_, text)| text).collect(); t.sort(); t }
#[test] fn a_name_changed_only_in_case_is_kept_by_undo_and_redo() {
    let f = F::new("case-undo"); fs::write(f.at("Note.txt"), "text").unwrap(); fs::write(f.at("other.txt"), "old").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::rename(f.at("Note.txt"), f.at("note.txt")).unwrap(); fs::write(f.at("other.txt"), "new").unwrap();
    s.finish("turn", 2).unwrap();
    s.undo("turn", 3).unwrap(); assert_eq!(texts(&f), ["old", "text"]);
    s.redo("turn", 4).unwrap(); assert_eq!(texts(&f), ["new", "text"]);
    s.undo("turn", 5).unwrap(); assert_eq!(texts(&f), ["old", "text"]);
}
#[test] fn a_folder_changed_only_in_case_keeps_its_files() {
    let f = F::new("case-folder"); fs::create_dir_all(f.at("Src/In")).unwrap();
    fs::write(f.at("Src/a.txt"), "a").unwrap(); fs::write(f.at("Src/In/b.txt"), "b").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::rename(f.at("Src"), f.at("src")).unwrap();
    fs::write(f.at("src/In/b.txt"), "agent").unwrap(); fs::write(f.at("src/new.txt"), "made").unwrap();
    s.finish("turn", 2).unwrap();
    s.undo("turn", 3).unwrap(); assert_eq!(texts(&f), ["a", "b"]);
    s.redo("turn", 4).unwrap(); assert_eq!(texts(&f), ["a", "agent", "made"]);
}
#[test] fn a_name_changed_in_case_and_text_goes_back_and_forth() {
    let f = F::new("case-text"); fs::write(f.at("Note.txt"), "text").unwrap();
    let s = f.store(); s.begin("turn", 1).unwrap();
    fs::rename(f.at("Note.txt"), f.at("note.txt")).unwrap(); fs::write(f.at("note.txt"), "agent").unwrap();
    s.finish("turn", 2).unwrap();
    s.undo("turn", 3).unwrap(); assert_eq!(texts(&f), ["text"]);
    s.redo("turn", 4).unwrap(); assert_eq!(texts(&f), ["agent"]);
}
