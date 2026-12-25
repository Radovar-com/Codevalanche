//! n10-S1 (MANDAT-FINAL v2.1, fișa S1): the safe merge. One candidate commit
//! with no held files and none of the agent's own history, delivered by
//! fast-forward after a passed check (n10-NATIV: no owner's "Merge" card
//! after it), never overwriting a file of the owner, with an undo. F = the project folder,
//! W = the agent's own checkout, X = the tip of the base branch in F.
//!
//! These tests only use what the tools, the owner's actions and the stored
//! settings show, so they also run (red) on the code from before S1. The
//! ones that need the new API are in `n10_s1_api_tests.rs`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::{Agent, Missions, MissionsResult, Phase};
use super::{args, setup, Fake, WS};

pub(crate) fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").current_dir(dir).args(args)
        .env("GIT_AUTHOR_NAME", "T").env("GIT_AUTHOR_EMAIL", "t@localhost").env("GIT_COMMITTER_NAME", "T").env("GIT_COMMITTER_EMAIL", "t@localhost")
        .output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

pub(crate) fn head(dir: &Path) -> String {
    git(dir, &["rev-parse", "HEAD"])
}

/// The tree of a commit: after "Undo merge" (a reverse commit, rule 5) the
/// files are as before the merge, while HEAD is a new commit.
pub(crate) fn tree(dir: &Path, commit: &str) -> String {
    git(dir, &["rev-parse", &format!("{commit}^{{tree}}")])
}

pub(crate) fn write(path: &Path, text: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

pub(crate) fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

#[cfg(unix)]
pub(crate) fn executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}
#[cfg(not(unix))]
pub(crate) fn executable(_path: &Path) {}

/// F on `main` with `checkout.txt`, `README.md`, `src/a.rs`, `dist/y.js` and a
/// `.gitignore`; W is the agent's checkout on its own branch.
pub(crate) fn repo(dir: &Path) -> (PathBuf, PathBuf) {
    let main = dir.join("shop");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    // This synthetic repo compares literal LF content after delivery and undo.
    // Keep the fixture independent of the owner's global Windows Git settings.
    git(&main, &["config", "--local", "core.autocrlf", "false"]);
    git(&main, &["config", "user.name", "Owner"]);
    git(&main, &["config", "user.email", "owner@example.com"]);
    write(&main.join("checkout.txt"), "card\n");
    write(&main.join("README.md"), "# shop\n");
    write(&main.join("src/a.rs"), "fn a() {}\nfn b() {}\n");
    write(&main.join("dist/y.js"), "y\n");
    write(&main.join(".gitignore"), "config.local\n");
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "start"]);
    let worktree = dir.join("wt-card");
    git(&main, &["worktree", "add", "-q", "-b", "projects/worker-card", worktree.to_str().unwrap()]);
    (main, worktree)
}

pub(crate) struct Lab {
    pub dir: tempfile::TempDir,
    pub missions: Missions,
    pub fake: Fake,
    pub main: PathBuf,
    pub wt: PathBuf,
    pub id: String,
    pub x: String,
}

/// An agent that finished, working in its own checkout W of F. Its base is
/// what the app keeps when W is made (K5.1): the branch and its commit.
pub(crate) fn lab() -> Lab {
    let dir = tempfile::tempdir().unwrap();
    let (main, wt) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let started = crate::engine_tests::start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let path = wt.to_str().unwrap().to_owned();
    missions.store.update_agent(&id, None, move |a| {
        a.worktree_path = Some(path.clone());
        Ok(())
    }).unwrap();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    let x = head(&main);
    // What the app keeps when it makes the checkout (`create_worktree`, K5.1,
    // RV2 round 3: the project's reference with it).
    missions.remember_merge_base(WS, &id, wt.to_str().unwrap(), None);
    Lab { dir, missions, fake, main, wt, id, x }
}

/// The owner's setup made before the agent's checkout: what the app keeps
/// is taken again, as for the project's first checkout (RV2 round 3, H1:
/// the reference is the owner's state). The merge state stays.
pub(crate) fn owner_setup_kept(missions: &Missions, id: &str, wt: &Path) {
    let key = id.to_owned();
    missions.store.update_project(WS, move |p| {
        p.settings.merge_reference = None;
        if let Some(entry) = p.settings.agent_merges.get_mut(&key).and_then(Value::as_object_mut) { entry.remove("base"); }
        Ok(())
    }).unwrap();
    missions.remember_merge_base(WS, id, wt.to_str().unwrap(), None);
}

impl Lab {
    pub fn pass(&self) -> Value {
        crate::tools::call(&self.missions, WS, "c", "missions_verify_agent", &args(json!({"agent": self.id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})))
    }
    pub fn act(&self, action: &str) -> MissionsResult<Agent> {
        self.missions.task_action(WS, &self.id, None, action, None)
    }
    pub fn merge(&self) -> Value {
        self.missions.project_of(WS).unwrap().settings.agent_merges.get(&self.id).cloned().unwrap_or(Value::Null)
    }
    pub fn state(&self) -> String {
        self.merge()["state"].as_str().unwrap_or_default().to_owned()
    }
    /// `(path, why)` of each held file.
    pub fn held(&self) -> Vec<(String, String)> {
        self.merge()["held"].as_array().into_iter().flatten()
            .map(|h| (h["path"].as_str().unwrap_or_default().to_owned(), h["why"].as_str().unwrap_or_default().to_owned()))
            .collect()
    }
    /// Passed: the passed check itself delivers (n10-NATIV, no owner's
    /// "Merge" card after it); a wait or a held list stays as it comes.
    pub fn deliver(&self) {
        self.pass();
        assert_ne!(self.state(), "ready", "a passed check never waits for the owner's click: {}", self.merge());
    }
    pub fn rows(&self) -> Vec<String> {
        self.fake.w().posts.iter().map(|(_, b)| b.clone()).collect()
    }
}

/// A passed check that merges nothing yet: git has no identity in F while it
/// is given (the merge waits, `identity`), then the owner's identity is back.
pub(crate) fn passed_while_waiting(missions: &Missions, id: &str, main: &Path) {
    git(main, &["config", "user.email", ""]);
    crate::tools::call(missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[id]["reason"], "identity");
    git(main, &["config", "user.email", "owner@example.com"]);
}

/// n10-NATIV: a candidate stored "ready" as a version with the owner's
/// "Merge" card left it: made by `prepare` against what the app kept, stored
/// in the form that version stored (`state_of`), waiting for the click.
pub(crate) fn store_ready_as_before(missions: &Missions, id: &str) -> Value {
    let project = missions.project_of(WS).unwrap();
    let agent = missions.store.agent(id).unwrap().unwrap();
    let previous = project.settings.agent_merges.get(id).cloned().unwrap_or_else(|| json!({}));
    let base = previous.get("base").filter(|b| b.is_object()).cloned()
        .and_then(|mut base| { base["reference"] = project.settings.merge_reference.clone()?; Some(base) });
    let outcome = crate::merge::prepare(agent.worktree_path.as_deref().unwrap(), &agent.title, base.as_ref(), &previous["choices"]);
    let crate::merge::GitMerge::Ready { branch, target, candidate } = outcome else { panic!("not ready: {outcome:?}") };
    let mut state = json!({"state": "ready", "branch": branch, "target": target, "files": candidate["files"].clone(), "candidate": candidate, "atMs": 1});
    for key in ["base", "choices"] {
        if let Some(value) = previous.get(key) { state[key] = value.clone(); }
    }
    let (key, stored) = (id.to_owned(), state.clone());
    missions.store.update_project(WS, move |p| { p.settings.agent_merges.insert(key, stored); Ok(()) }).unwrap();
    state
}

fn files_in(dir: &Path, rev: &str) -> Vec<String> {
    git(dir, &["ls-tree", "-r", "--name-only", rev]).lines().map(str::to_owned).collect()
}

#[test]
fn n10_s1_01_uncommitted_env_is_held() {
    let lab = lab();
    write(&lab.wt.join(".env"), "STRIPE=1\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    assert!(lab.held().contains(&(".env".into(), "name".into())), "{:?}", lab.held());
    assert!(!lab.held().iter().any(|(p, _)| p == "src/a.rs"));
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_02_committed_env_is_held() {
    let lab = lab();
    write(&lab.wt.join(".env"), "STRIPE=1\n");
    git(&lab.wt, &["add", "-f", ".env"]);
    git(&lab.wt, &["commit", "-q", "-m", "env"]);
    assert_eq!(git(&lab.wt, &["status", "--porcelain"]), "");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    assert_eq!(lab.held(), vec![(".env".to_owned(), "name".to_owned())]);
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_03_without_held_delivers_clean_tree() {
    let lab = lab();
    write(&lab.wt.join(".env"), "STRIPE=1\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held");
    lab.act("merge_without").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    let c = head(&lab.main);
    assert_eq!(lab.merge()["commit"], json!(c));
    assert!(!files_in(&lab.main, &c).contains(&".env".to_owned()));
    assert!(files_in(&lab.main, &c).contains(&"src/a.rs".to_owned()));
    assert!(!lab.main.join(".env").exists());
    assert!(lab.wt.join(".env").exists(), "the held file stays on disk in W");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
}

/// N02: the list grew after the card was drawn; the owner said yes to the one shown.
#[test]
fn n02_with_or_without_them_is_only_for_the_list_the_card_showed() {
    let lab = lab();
    write(&lab.wt.join(".env"), "STRIPE=1\n");
    lab.pass();
    let shown = lab.merge()["heldHash"].as_str().unwrap().to_owned();
    write_pem_sample(&lab.wt.join("secret.pem"), "PRIVATE KEY", "x", false);
    crate::tools::call(&lab.missions, WS, "c2", "missions_verify_agent", &args(json!({"agent": lab.id, "outcome": "passed", "note": "Again.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    let now = lab.merge()["heldHash"].as_str().unwrap().to_owned();
    assert_ne!(now, shown, "{}", lab.merge());
    for action in ["merge_with", "merge_without"] {
        let refused = lab.missions.task_action_intent(WS, &lab.id, None, action, Some(&shown), Some(action)).unwrap_err();
        assert_eq!(refused.code, "projects_merge_changed");
    }
    assert_eq!((lab.state().as_str(), head(&lab.main)), ("held", lab.x.clone()));
}

// Malformed test files only. Check both an unfinished header and a closed block.
fn write_pem_sample(path: &Path, label: &str, body: &str, closed: bool) {
    let end = if closed { format!("-----END {label}-----\n") } else { String::new() };
    write(path, &format!("-----BEGIN {label}-----\n{body}\n{end}"));
}

#[test]
fn n10_s1_04_single_commit_no_agent_history() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    git(&lab.wt, &["commit", "-q", "-am", "one"]);
    write_pem_sample(&lab.wt.join("secret.pem"), "PRIVATE KEY", "x", false);
    git(&lab.wt, &["add", "secret.pem"]);
    git(&lab.wt, &["commit", "-q", "-m", "two"]);
    git(&lab.wt, &["rm", "-q", "secret.pem"]);
    git(&lab.wt, &["commit", "-q", "-m", "three"]);
    lab.pass();
    assert_eq!(lab.state(), "held", "a secret in the history is held: {}", lab.merge());
    lab.act("merge_without").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_eq!(git(&lab.main, &["rev-list", "--count", &format!("{}..HEAD", lab.x)]), "1");
    assert_eq!(git(&lab.main, &["log", "HEAD", "--format=%H", "--", "secret.pem"]), "");
}

#[test]
fn n10_s1_05_hook_failure_fails_delivery() {
    let lab = lab();
    let hooks = lab.dir.path().join("hooks");
    write(&hooks.join("pre-commit"), "#!/bin/sh\necho 'lint failed: fix it' >&2\nexit 1\n");
    executable(&hooks.join("pre-commit"));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    // Kept as the base: the owner's own hooks, from before the agent.
    owner_setup_kept(&lab.missions, &lab.id, &lab.wt);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let before = head(&lab.wt);
    lab.pass();
    assert_eq!(lab.state(), "failed", "{}", lab.merge());
    assert_eq!(lab.merge()["reason"], "hook");
    assert!(lab.merge()["note"].as_str().unwrap_or_default().contains("lint failed"), "{}", lab.merge());
    assert_eq!(head(&lab.wt), before);
    assert_eq!(git(&lab.wt, &["diff", "--cached", "--name-only"]), "", "the index is put back");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_06_base_moved_waits() {
    let lab = lab();
    git(&lab.main, &["checkout", "-q", "-b", "other"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("base_moved")), "{}", lab.merge());
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_07_untracked_collision_waits() {
    let lab = lab();
    write(&lab.main.join("notes.txt"), "the owner's notes\n");
    write(&lab.wt.join("notes.txt"), "the agent's notes\n");
    lab.deliver();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("untracked_collision")), "{}", lab.merge());
    assert_eq!(lab.merge()["files"], json!(["notes.txt"]));
    assert_eq!(read(&lab.main.join("notes.txt")), "the owner's notes\n");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_08_ignored_collision_waits() {
    let lab = lab();
    write(&lab.main.join("config.local"), "OWNER\n");
    write(&lab.wt.join("config.local"), "AGENT\n");
    git(&lab.wt, &["add", "-f", "config.local"]);
    git(&lab.wt, &["commit", "-q", "-m", "local"]);
    lab.deliver();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("ignored_collision")), "{}", lab.merge());
    assert_eq!(read(&lab.main.join("config.local")), "OWNER\n");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_09_unrelated_dirty_file_does_not_block() {
    let lab = lab();
    write(&lab.main.join("README.md"), "# shop, being edited\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_eq!(read(&lab.main.join("README.md")), "# shop, being edited\n");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
}

#[test]
fn n10_s1_10_overlapping_dirty_file_waits() {
    let lab = lab();
    write(&lab.main.join("src/a.rs"), "the owner's edit\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("dirty")), "{}", lab.merge());
    assert_eq!(lab.merge()["files"], json!(["src/a.rs"]));
    assert_eq!(read(&lab.main.join("src/a.rs")), "the owner's edit\n");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_11_target_advanced_merges_forward() {
    let lab = lab();
    write(&lab.main.join("README.md"), "# shop Y\n");
    git(&lab.main, &["commit", "-q", "-am", "Y"]);
    let y = head(&lab.main);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    let c = head(&lab.main);
    assert_eq!(git(&lab.main, &["rev-parse", &format!("{c}^")]), y, "C's parent is Y");
    assert_eq!(git(&lab.main, &["rev-list", "--count", &format!("{y}..{c}")]), "1");
    assert_eq!(read(&lab.main.join("README.md")), "# shop Y\n");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
}

#[test]
fn n10_s1_12_target_advanced_conflict_waits() {
    let lab = lab();
    write(&lab.main.join("src/a.rs"), "fn a() { owner }\nfn b() {}\n");
    git(&lab.main, &["commit", "-q", "-am", "Y"]);
    let y = head(&lab.main);
    write(&lab.wt.join("src/a.rs"), "fn a() { agent }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("conflict")), "{}", lab.merge());
    assert_eq!(head(&lab.main), y);
    assert_eq!(git(&lab.main, &["status", "--porcelain"]), "");
    let merge_head = git(&lab.wt, &["rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"]);
    assert!(!Path::new(&merge_head).exists(), "no half merge left in W");
}

#[test]
fn n10_s1_13_undo_restores_head_keeps_unstaged() {
    // Realigned for probe A4 (1.1.69.7, rule 5): Undo is a reverse commit on
    // top of C, never a reset: the files are X's again, history keeps C.
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.state(), "delivered");
    let c = head(&lab.main);
    write(&lab.main.join("README.md"), "unsaved\n");
    lab.act("merge_undo").unwrap();
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD~1"]), c, "a reverse commit on top of C");
    assert_eq!(tree(&lab.main, "HEAD"), tree(&lab.main, &lab.x), "the files are X's again");
    assert_eq!(read(&lab.main.join("README.md")), "unsaved\n");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() {}\nfn b() {}\n");
    assert_eq!(lab.state(), "undone");
}

#[test]
fn n10_s1_14_undo_not_offered_after_new_commit() {
    // Realigned 16 Nov 2026 (Coordinator like threads, rule 5): a later commit
    // alone no longer withdraws Undo (it reverts, n10_threads_05); a later
    // commit that changed the merge's own files still does, touching nothing.
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    write(&lab.main.join("src/a.rs"), "fn a() { 2 }\nfn b() {}\n");
    git(&lab.main, &["add", "src/a.rs"]);
    git(&lab.main, &["commit", "-q", "-m", "later"]);
    let after = head(&lab.main);
    assert!(lab.act("merge_undo").is_err());
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "changed_after"}));
    assert_eq!(head(&lab.main), after);
}

#[test]
fn n10_s1_15_undo_not_offered_with_staged_changes() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    let c = head(&lab.main);
    write(&lab.main.join("README.md"), "staged\n");
    git(&lab.main, &["add", "README.md"]);
    assert!(lab.act("merge_undo").is_err());
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "staged_changes"}));
    assert_eq!(head(&lab.main), c);
    assert_eq!(git(&lab.main, &["diff", "--cached", "--name-only"]), "README.md", "the index is unchanged");
}

#[test]
fn n10_s1_16_missing_identity_waits() {
    let lab = lab();
    // An empty local value hides any global one: git has no email here.
    git(&lab.main, &["config", "user.email", ""]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("waiting".into(), json!("identity")), "{}", lab.merge());
    let rows = lab.rows().iter().filter(|r| r.contains("missions.mergeWaiting]")).count();
    for _ in 0..3 {
        lab.fake.advance_for_tests(crate::merge::RETRY_MS);
        lab.missions.tick(WS).unwrap();
    }
    assert_eq!(lab.rows().iter().filter(|r| r.contains("missions.mergeWaiting]")).count(), rows, "one card, not one per try");
    assert!(!git(&lab.main, &["log", "--all", "--format=%ae"]).contains("codevalanche@localhost"));
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_18_failed_check_cancels_pending_delivery() {
    let lab = lab();
    write(&lab.main.join("src/a.rs"), "the owner's edit\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.merge()["reason"], "dirty");
    crate::tools::call(&lab.missions, WS, "c", "missions_verify_agent", &args(json!({"agent": lab.id, "outcome": "failed", "note": "the totals are wrong"})));
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() {}\n");
    lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    lab.missions.tick(WS).unwrap();
    assert_eq!(head(&lab.main), lab.x, "nothing delivered");
    assert_eq!(lab.state(), "none", "{}", lab.merge());
}

#[test]
fn n10_s1_19_large_file_and_build_dir_held() {
    let lab = lab();
    std::fs::write(lab.wt.join("video.bin"), vec![b'a'; 6 * 1024 * 1024]).unwrap();
    write(&lab.wt.join("dist/x.js"), "built\n");
    write(&lab.wt.join("dist/y.js"), "y changed\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    let mut held = lab.held();
    held.sort();
    assert_eq!(held, vec![("dist/x.js".to_owned(), "build".to_owned()), ("video.bin".to_owned(), "size".to_owned())]);
}

#[test]
fn n10_s1_20_env_example_not_held() {
    let lab = lab();
    write(&lab.wt.join(".env.example"), "STRIPE=\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert!(lab.held().is_empty());
    assert_eq!(read(&lab.main.join(".env.example")), "STRIPE=\n", "merged with the rest");
}

#[test]
fn n10_s1_21_undo_not_offered_on_other_branch() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    let c = head(&lab.main);
    git(&lab.main, &["checkout", "-q", "-b", "other"]);
    assert_eq!(head(&lab.main), c);
    assert!(lab.act("merge_undo").is_err());
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "branch_changed"}));
    assert_eq!(head(&lab.main), c);
}

/// Probe A4 (1.1.69.7): the owner's folder visits another branch after a
/// merge and comes back. Undo is a reverse commit (rule 5, `git revert`),
/// never a reset, so the visit takes nothing away: on the other branch the
/// card says to switch back, and back on the target branch Undo works again.
pub(crate) fn sweep(lab: &Lab) {
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["triedMs"] = json!(0); Ok(()) }).unwrap();
    let project = lab.missions.project_of(WS).unwrap();
    lab.missions.retry_merges(&project).unwrap();
}

#[test]
fn n10_threads_06_undo_survives_a_visit_to_another_branch_and_reverts() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    let c = head(&lab.main);
    git(&lab.main, &["checkout", "-q", "-b", "other"]);
    sweep(&lab);
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "branch_changed"}), "on another branch it waits");
    git(&lab.main, &["checkout", "-q", "main"]);
    sweep(&lab);
    assert_eq!(lab.merge()["undo"], json!({"offered": true}), "back on main it is offered again: {}", lab.merge());
    write(&lab.main.join("README.md"), "unsaved\n");
    lab.act("merge_undo").unwrap();
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD~1"]), c, "one reverse commit on top of the merge: nothing rewritten");
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD^{tree}"]), git(&lab.main, &["rev-parse", &format!("{}^{{tree}}", lab.x)]), "the files are as before the merge");
    assert!(git(&lab.main, &["log", "-1", "--format=%s"]).starts_with("Revert"), "a revert commit");
    assert_eq!(read(&lab.main.join("README.md")), "unsaved\n", "the owner's unsaved edit is kept");
    assert_eq!(lab.state(), "undone");
    assert_eq!(lab.merge()["revert"], head(&lab.main));
}

#[test]
fn n10_threads_06b_undo_after_a_visit_and_a_later_commit_on_other_files() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    let c = head(&lab.main);
    git(&lab.main, &["checkout", "-q", "-b", "other"]);
    sweep(&lab);
    git(&lab.main, &["checkout", "-q", "main"]);
    write(&lab.main.join("README.md"), "# shop later\n");
    git(&lab.main, &["commit", "-q", "-am", "later"]);
    let later = head(&lab.main);
    sweep(&lab);
    assert_eq!(lab.merge()["undo"], json!({"offered": true}), "{}", lab.merge());
    lab.act("merge_undo").unwrap();
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD~1"]), later);
    assert!(git(&lab.main, &["merge-base", "--is-ancestor", &c, "HEAD"]).is_empty(), "the merge stays in history");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() {}\nfn b() {}\n", "the merge's work is reversed");
    assert_eq!(read(&lab.main.join("README.md")), "# shop later\n", "later work kept");
    assert_eq!(lab.state(), "undone");
}

#[test]
fn n10_s1_22_dirty_over_10_minutes_gives_one_card() {
    let lab = lab();
    write(&lab.main.join("src/a.rs"), "the owner's edit\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.merge()["reason"], "dirty");
    lab.fake.advance_for_tests(11 * 60_000);
    for _ in 0..3 {
        lab.missions.tick(WS).unwrap();
        lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    }
    let cards: Vec<String> = lab.rows().into_iter().filter(|r| r.contains("missions.mergeStuck]")).collect();
    assert_eq!(cards.len(), 1, "{cards:?}");
    assert!(cards[0].contains("merge_retry") && cards[0].contains("merge_cancel"), "{cards:?}");
    assert_eq!(read(&lab.main.join("src/a.rs")), "the owner's edit\n");
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_25_secret_content_in_ordinary_file_is_held() {
    let lab = lab();
    write_pem_sample(&lab.wt.join("notes.md"), "RSA PRIVATE KEY", "abc", true);
    let mut big = "x".repeat(3 * 1024 * 1024);
    big.push_str(&format!("\ntoken = ghp_{}\n", "a".repeat(36)));
    write(&lab.wt.join("big.txt"), &big);
    lab.pass();
    let mut held = lab.held();
    held.sort();
    assert_eq!(held, vec![("big.txt".to_owned(), "content".to_owned()), ("notes.md".to_owned(), "content".to_owned())], "{}", lab.merge());
}

#[test]
fn n10_s1_26_hotfix_secret_names_still_held() {
    let lab = lab();
    let names = [".envrc", "prod.env", "secrets.yaml", "x.tfvars", "credentials", "kubeconfig", ".docker/config.json", "appsettings.Production.json", "key.p8"];
    for name in names {
        write(&lab.wt.join(name), "v\n");
    }
    write(&lab.wt.join(".env.example"), "v\n");
    write(&lab.wt.join("secrets.sample"), "v\n");
    lab.pass();
    let held = lab.held();
    for name in names {
        assert!(held.contains(&(name.to_owned(), "name".to_owned())), "{name}: {held:?}");
    }
    assert_eq!(held.len(), names.len(), "{held:?}");
}

#[test]
fn n10_s1_27_passed_delivers_and_says_so_once() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let answer = lab.pass();
    assert_eq!(answer["check"]["merge"]["state"], "delivered", "{answer}");
    assert_eq!(lab.state(), "delivered");
    assert_eq!(head(&lab.main), lab.merge()["commit"].as_str().unwrap());
    assert_eq!(lab.rows().iter().filter(|r| r.contains("missions.mergeReady]")).count(), 0, "no \"Merge\" card after a passed check");
    assert_eq!(lab.rows().iter().filter(|r| r.contains("missions.merged]")).count(), 1);
    // U1a.2 (j): what the merge changed is the candidate's files.
    assert_eq!(lab.merge()["candidate"]["files"], serde_json::json!(["src/a.rs"]), "{}", lab.merge());
    // The owner's "Merge" has nothing left to merge.
    assert!(lab.act("merge_deliver").is_err());
}

#[test]
fn n10_s1_29_undone_or_declined_is_not_delivered_again() {
    // (a) undone
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    lab.act("merge_undo").unwrap();
    // Undo is a reverse commit (rule 5, probe A4): the files are X's again.
    let undone = head(&lab.main);
    assert_eq!(tree(&lab.main, &undone), tree(&lab.main, &lab.x));
    let path = lab.wt.to_str().unwrap().to_owned();
    lab.missions.store.update_agent(&lab.id, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    lab.pass();
    lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    lab.missions.tick(WS).unwrap();
    assert_eq!(lab.state(), "undone");
    assert_eq!(head(&lab.main), undone);
    lab.act("merge_again").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_ne!(head(&lab.main), undone);
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n", "merged again over the reverse commit");

    // (b) declined, while the merge waits on the owner's own edit
    let lab = self::lab();
    write(&lab.main.join("src/a.rs"), "the owner's edit\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["reason"], "dirty", "{}", lab.merge());
    lab.act("merge_decline").unwrap();
    assert_eq!(lab.state(), "declined");
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() {}\n");
    lab.pass();
    lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    lab.missions.tick(WS).unwrap();
    assert_eq!(lab.state(), "declined");
    assert_eq!(head(&lab.main), lab.x);
    lab.act("merge_again").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

#[test]
fn n10_s1_30_slow_hook_does_not_block_engine() {
    let dir = tempfile::tempdir().unwrap();
    let (main, wt) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let started = crate::engine_tests::start(&missions, "call_1", 2);
    let a = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let b = started["agents"][1]["id"].as_str().unwrap().to_owned();
    let path = wt.to_str().unwrap().to_owned();
    missions.store.update_agent(&a, None, move |x| { x.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    fake.set("run_2", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    missions.remember_merge_base(WS, &a, &wt.to_str().unwrap(), None);
    // No identity yet: A waits, and the poll tries again by itself.
    git(&main, &["config", "user.email", ""]);
    write(&wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    crate::tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": a, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&a]["reason"], "identity");
    git(&main, &["config", "user.email", "owner@example.com"]);
    let hooks = dir.path().join("hooks");
    write(&hooks.join("pre-commit"), "#!/bin/sh\nsleep 5\nexit 0\n");
    executable(&hooks.join("pre-commit"));
    git(&main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    owner_setup_kept(&missions, &a, &wt);
    fake.advance_for_tests(crate::merge::RETRY_MS);
    let waited = std::thread::scope(|scope| {
        let poll = scope.spawn(|| missions.tick(WS).unwrap());
        std::thread::sleep(Duration::from_millis(800));
        let at = Instant::now();
        // The engine's own lock: a tool that takes it, and a read.
        crate::tools::call(&missions, WS, "c", "missions_rename_agent", &args(json!({"agent": b, "title": "Task B renamed"})));
        crate::tools::call(&missions, WS, "c", "missions_read_agent", &args(json!({"agent": b})));
        let waited = at.elapsed();
        poll.join().unwrap();
        waited
    });
    assert!(waited < Duration::from_secs(1), "the engine waited {waited:?} for A's hook");
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&a]["state"], "ready", "{}", missions.project_of(WS).unwrap().settings.agent_merges[&a]);
}

/// n10-NATIV: a stored "ready" candidate whose target moved on is made again
/// on the new tip and merged by itself, once (K5.2 and T1).
#[test]
fn n10_nativ_target_advanced_after_ready_is_remade_and_merged_once() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    store_ready_as_before(&lab.missions, &lab.id);
    assert_eq!(lab.state(), "ready", "{}", lab.merge());
    write(&lab.main.join("README.md"), "# shop Y\n");
    git(&lab.main, &["commit", "-q", "-am", "Y"]);
    let y = head(&lab.main);
    let merged = lab.missions.auto_deliver(WS, &lab.id).unwrap().unwrap();
    assert_eq!(merged["state"], "delivered", "{merged}");
    let c = head(&lab.main);
    assert_eq!(git(&lab.main, &["rev-parse", &format!("{c}^")]), y, "made again on Y");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
    assert_eq!(read(&lab.main.join("README.md")), "# shop Y\n");
}

/// n10-NATIV, the bound of K5.4 b: a candidate already made again once
/// because the target moved on, whose target moves on again, is made again
/// and waits; the chat line says why and asks the Coordinator to check it
/// again (RV1 F1: no owner's card). Its passed check then delivers it.
#[test]
fn n10_nativ_target_advanced_twice_waits_for_the_coordinators_check_again() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    store_ready_as_before(&lab.missions, &lab.id);
    // As left by the first remake (`deliver_now`, K5.4 b).
    let key = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&key).unwrap()["remade"] = json!(true); Ok(()) }).unwrap();
    write(&lab.main.join("README.md"), "# shop Y\n");
    git(&lab.main, &["commit", "-q", "-am", "Y"]);
    let y = head(&lab.main);
    let waits = lab.missions.auto_deliver(WS, &lab.id).unwrap().unwrap();
    assert_eq!((waits["state"].clone(), waits["remade"].clone()), (json!("ready"), json!(true)), "{waits}");
    assert_eq!(waits["candidate"]["target"], json!(y), "made again on Y");
    assert_eq!(head(&lab.main), y, "not merged by itself a second time");
    let line = lab.rows().last().cloned().unwrap_or_default();
    assert!(line.contains("missions.mergeReady]") && line.contains("\"remade\":true"), "{line}");
    let notes: Vec<String> = lab.missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().into_iter().map(|i| i.body).collect();
    let note = notes.iter().find(|n| n.contains("moved on after its check")).unwrap_or_else(|| panic!("{notes:?}"));
    assert!(note.contains("Check it again") && !note.contains("owner's \"Merge\""), "{note}");
    // Its pass is for the candidate before: the Coordinator's check again is
    // taken (not "already passed") and, passed, delivers it by itself.
    let checks = lab.missions.store.agent_checks(WS, &lab.id).unwrap();
    assert_eq!(checks.last().and_then(|c| c.stale_reason.clone()).as_deref(), Some("target_moved"));
    let answer = lab.pass();
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD^"]), y);
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
}
