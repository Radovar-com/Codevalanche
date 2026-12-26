//! One managed save starts fewer Git programs, and still sees what another
//! program changes while it runs.
use super::perf_23n_activity_state_tests::{COMMANDS, CONFIG_READS};
use super::private_tests::git;
use super::*;

const FILE: &str = "note.txt";
type At = fn(&[&str]) -> bool;
type Plant = (At, Box<dyn FnOnce(&Path)>);
thread_local! {
    /// Done once, right after the first command that matches.
    static PLANT: std::cell::RefCell<Option<Plant>> = const { std::cell::RefCell::new(None) };
}
pub(super) fn after(root: &Path, args: &[&str]) {
    let due = PLANT.with(|p| p.borrow_mut().take_if(|(at, _)| at(args)));
    if let Some((_, plant)) = due {
        plant(root);
    }
}

/// The moments just before each command that writes.
const GAPS: [(&str, At); 3] = [
    ("before the reset", |args| args == ["rev-parse", "--verify", "HEAD"]),
    ("before the add", |args| args[0] == "reset"),
    ("before the commit", |args| args == ["diff", "--cached", "--name-only"]),
];

/// A managed project with one commit.
fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    assert!(initialize_repository(dir.path()).unwrap());
    git(dir.path(), &["config", "core.autocrlf", "false"]);
    assert!(save(dir.path(), "first\n").is_some());
    dir
}
fn save(root: &Path, text: &str) -> Option<String> {
    std::fs::write(root.join(FILE), text).unwrap();
    commit_snapshot(root, "Saved note.txt.", &[FILE.into()]).unwrap()
}
fn save_with(root: &Path, text: &str, at: At, plant: impl FnOnce(&Path) + 'static) -> Option<String> {
    PLANT.set(Some((at, Box::new(plant))));
    let sha = save(root, text);
    assert!(PLANT.take().is_none(), "nothing was changed during the save");
    sha
}
fn head(root: &Path) -> String {
    run(root, &["rev-parse", "HEAD"]).unwrap().trim().into()
}
fn committed(root: &Path) -> String {
    run(root, &["show", &format!("HEAD:{FILE}")]).unwrap()
}

#[test]
fn a_save_reads_the_settings_again_only_before_it_reads_files() {
    let dir = project();
    let root = dir.path();
    COMMANDS.with(|c| c.borrow_mut().clear());
    CONFIG_READS.set(0);
    let sha = save(root, "second\n").expect("a managed save commits");
    let reads = CONFIG_READS.get();
    let commands = COMMANDS.with(|c| c.take());
    // The first check for filters asks Git once more, outside both counts.
    let programs = commands.len() + reads + 1;
    eprintln!("Git programs {programs}, settings reads {reads}, commands {commands:?}");
    assert_eq!((sha, committed(root).as_str()), (head(root), "second\n"));
    // A filter of the person, Git LFS for one, is looked for among the files.
    let own_filter = commands.iter().any(|c| c == "check-attr");
    assert_eq!((programs, reads), if own_filter { (22, 5) } else { (18, 4) });
    // Nothing is kept once the save is over.
    CONFIG_READS.set(0);
    head(root);
    head(root);
    assert_eq!(CONFIG_READS.get(), 2);
}

#[test]
fn a_setting_changed_during_a_save_is_used_by_its_next_step() {
    // The line endings are applied by the add.
    for (n, (gap, at)) in GAPS.into_iter().enumerate() {
        let dir = project();
        let root = dir.path();
        let sha = save_with(root, "again\r\n", at, |root| git(root, &["config", "core.autocrlf", "true"]));
        assert_eq!(sha, Some(head(root)), "{gap}");
        assert_eq!(committed(root), if n < 2 { "again\n" } else { "again\r\n" }, "{gap}");
    }
}

#[test]
fn an_ignore_file_changed_during_a_save_is_used_by_its_next_step() {
    for (gap, at) in GAPS.into_iter().take(2) {
        let dir = project();
        let root = dir.path();
        let before = head(root);
        std::fs::write(root.join("new.txt"), "new\n").unwrap();
        std::fs::write(root.join(".git/ignored"), "new.txt\n").unwrap();
        PLANT.set(Some((at, Box::new(|root: &Path| {
            let file = root.join(".git/ignored").to_string_lossy().replace('\\', "/");
            git(root, &["config", "core.excludesFile", &file]);
        }))));
        let saved = commit_snapshot(root, "Saved new.txt.", &["new.txt".into()]);
        assert!(PLANT.take().is_none(), "nothing was changed during the save");
        assert!(saved.is_err(), "{gap}: an ignored file was added");
        assert_eq!(head(root), before, "{gap}");
    }
}

#[test]
fn a_filter_named_during_a_save_never_starts() {
    for (n, (gap, at)) in GAPS.into_iter().enumerate() {
        let dir = project();
        let root = dir.path();
        let before = head(root);
        std::fs::write(root.join(FILE), "again\n").unwrap();
        PLANT.set(Some((at, Box::new(|root: &Path| {
            let started = root.join(".git/started").to_string_lossy().replace('\\', "/");
            git(root, &["config", "filter.trap.clean", &format!("echo x >> '{started}'; cat")]);
            std::fs::create_dir_all(root.join(".git/info")).unwrap();
            std::fs::write(root.join(".git/info/attributes"), "*.txt filter=trap\n").unwrap();
        }))));
        let saved = commit_snapshot(root, "Saved note.txt.", &[FILE.into()]);
        assert!(PLANT.take().is_none(), "nothing was changed during the save");
        assert!(!root.join(".git/started").exists(), "the filter ran {gap}");
        assert_eq!(head(root), before, "{gap}");
        if n < 2 {
            assert_eq!(saved.unwrap(), None, "{gap}");
        } else {
            // The commit itself is refused, and what the add did stays.
            assert_eq!(saved.unwrap_err().code, "external_filter_blocked", "{gap}");
            assert_eq!(run(root, &["diff", "--cached", "--name-only"]).unwrap(), "note.txt\n", "{gap}");
        }
        std::fs::write(root.join(FILE), "plain\n").unwrap();
        git(root, &["add", FILE]);
        assert!(root.join(".git/started").exists(), "the fixture's filter never runs");
    }
}
