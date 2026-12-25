//! Another folder took the place of a project's own: the turns kept for the place never touch it.
use codevalanche_fs_journal::{error::FsErrorCode, turn::{set_aside, TurnObserver, TurnStore}};
use std::{fs, panic::{catch_unwind, AssertUnwindSafe}, path::{Path, PathBuf}, process::Command};

struct Place(PathBuf);
impl Place {
    fn new(label: &str) -> Self {
        let base = std::env::temp_dir().join(format!("cv-set-aside-{label}-{}", std::process::id()));
        fs::create_dir_all(base.join("project")).unwrap();
        fs::write(base.join("project/a.txt"), "old").unwrap();
        Self(base)
    }
    fn root(&self) -> PathBuf { self.0.join("project") }
    fn state(&self) -> PathBuf { self.0.join("state") }
    fn store(&self) -> TurnStore { TurnStore::open(&self.root(), &self.state()).unwrap() }
    fn text(&self) -> String { fs::read_to_string(self.root().join("a.txt")).unwrap() }
    /// The project folder goes away and a backup of it, with later work, stands in its place.
    fn replace(&self) {
        fs::rename(self.root(), self.0.join("gone")).unwrap();
        fs::create_dir(self.root()).unwrap();
        fs::write(self.root().join("a.txt"), "from the backup").unwrap();
    }
}
impl Drop for Place {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

fn dead_process() -> u32 {
    let mut child = Command::new(std::env::current_exe().unwrap()).arg("--list")
        .stdout(std::process::Stdio::null()).spawn().unwrap();
    child.wait().unwrap();
    child.id()
}

fn next_turn(place: &Place) {
    let store = place.store();
    store.recover(10).unwrap();
    assert_eq!(place.text(), "from the backup");
    store.begin("next", 11).unwrap();
    fs::write(place.root().join("a.txt"), "agent").unwrap();
    store.finish("next", 12).unwrap();
    store.undo("next", 13).unwrap();
    assert_eq!(place.text(), "from the backup", "Undo works again, from the folder as it was linked");
}

#[test]
fn a_turn_cut_off_in_the_folder_before_is_never_rolled_back_over_the_new_one() {
    let place = Place::new("active");
    place.store().begin_with_owner("cut", 1, dead_process()).unwrap();
    fs::write(place.root().join("a.txt"), "agent").unwrap();
    place.replace();
    set_aside(&place.root(), &place.state(), 5).unwrap();
    assert!(place.store().list().unwrap().is_empty(), "no turn of the folder before offers Undo here");
    next_turn(&place);
}

#[test]
fn an_undo_cut_off_in_the_folder_before_is_never_finished_over_the_new_one() {
    let place = Place::new("restore");
    let mut store = place.store();
    store.begin("turn", 1).unwrap();
    fs::write(place.root().join("a.txt"), "agent").unwrap();
    store.finish("turn", 2).unwrap();
    store.set_observer(Some(TurnObserver::new(|point| assert!(!point.starts_with("restore:intent-durable"), "simulated crash"))));
    assert!(catch_unwind(AssertUnwindSafe(|| store.undo("turn", 3))).is_err());
    drop(store);
    place.replace();
    set_aside(&place.root(), &place.state(), 5).unwrap();
    next_turn(&place);
}

#[test]
fn a_turn_that_still_runs_keeps_its_place() {
    let place = Place::new("running");
    place.store().begin("runs", 1).unwrap();
    let refused = set_aside(&place.root(), &place.state(), 5).unwrap_err();
    assert_eq!(refused.code, FsErrorCode::LockBusy);
    assert_eq!(place.store().list().unwrap().len(), 1);
}

/// Its agent may still write here by the full path, so the new folder is not linked under it.
#[test]
fn a_turn_that_still_runs_in_the_folder_before_refuses_the_new_one() {
    let place = Place::new("running-replaced");
    place.store().begin("runs", 1).unwrap();
    place.replace();
    let refused = set_aside(&place.root(), &place.state(), 5).unwrap_err();
    assert_eq!(refused.code, FsErrorCode::LockBusy);
}

#[test]
fn a_place_without_turns_has_nothing_to_set_aside() {
    let place = Place::new("none");
    set_aside(&place.root(), &place.state(), 5).unwrap();
    assert!(!Path::new(&place.state().join("agent-turns")).exists());
}

/// Agent copies of older versions stand inside the project folder.
fn agent_copy(place: &Place, contents: &str) -> std::path::PathBuf {
    let copy = place.root().join(".creator-worktrees/agent");
    fs::create_dir_all(&copy).unwrap();
    fs::write(copy.join("b.txt"), contents).unwrap();
    copy
}

#[test]
fn a_turn_cut_off_in_an_agent_copy_of_the_folder_before_is_never_rolled_back_either() {
    let place = Place::new("agent-copy");
    let copy = agent_copy(&place, "old");
    TurnStore::open(&copy, &place.state()).unwrap().begin_with_owner("cut", 1, dead_process()).unwrap();
    fs::write(copy.join("b.txt"), "agent").unwrap();
    place.replace();
    agent_copy(&place, "from the backup");
    set_aside(&place.root(), &place.state(), 5).unwrap();
    let store = TurnStore::open(&copy, &place.state()).unwrap();
    store.recover(10).unwrap();
    assert_eq!(fs::read_to_string(copy.join("b.txt")).unwrap(), "from the backup");
    store.begin("next", 11).unwrap();
}

#[test]
fn an_agent_copy_that_still_works_keeps_every_place() {
    let place = Place::new("agent-copy-busy");
    let copy = agent_copy(&place, "old");
    TurnStore::open(&place.root(), &place.state()).unwrap().begin_with_owner("cut", 1, dead_process()).unwrap();
    TurnStore::open(&copy, &place.state()).unwrap().begin("live", 1).unwrap();
    set_aside(&place.root(), &place.state(), 5).unwrap_err();
    assert_eq!(TurnStore::open(&place.root(), &place.state()).unwrap().list().unwrap().len(), 1);
}
