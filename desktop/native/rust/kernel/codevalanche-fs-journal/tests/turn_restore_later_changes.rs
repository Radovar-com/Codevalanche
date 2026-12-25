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
