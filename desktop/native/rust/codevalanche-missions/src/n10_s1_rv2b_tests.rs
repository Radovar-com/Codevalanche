//! RV2 attack tests on S1, round 2 (14 Nov 2026), kept in the suite. Each asserts the SAFE outcome.
use std::time::Duration;
use serde_json::json;
use super::n10_s1_tests::{executable, git, head, lab, write, Lab};
use super::WS;

/// The checkout as the project's first (RV2 round 3, H1: the owner's setup
/// before it is the project's reference).
fn real_base(lab: &Lab) {
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) } }).unwrap();
    lab.missions.remember_merge_base(WS, &lab.id, lab.wt.to_str().unwrap(), None);
}

/// b1: a hook written into .git/hooks AFTER the candidate is ready (by another agent of the
/// project, or a process the agent left running) runs when it is delivered.
#[test]
fn rv2_b1_hook_written_after_ready_never_runs_at_deliver() {
    let lab = lab();
    real_base(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    super::n10_s1_tests::passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    super::n10_s1_tests::store_ready_as_before(&lab.missions, &lab.id);
    let martor = lab.dir.path().join("martor-b1.txt");
    write(&lab.main.join(".git/hooks/post-merge"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    executable(&lab.main.join(".git/hooks/post-merge"));
    let r = lab.missions.auto_deliver(WS, &lab.id);
    println!("B1 r={:?} state={} martor={} moved={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), martor.exists(), head(&lab.main) != lab.x);
    assert!(!martor.exists(), "a hook written after the candidate was made ran at the merge; state={}", lab.state());
}

/// b2: a filter set after ready runs at deliver's `git status` in W.
#[test]
fn rv2_b2_filter_set_after_ready_never_runs_at_deliver() {
    let lab = lab();
    real_base(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    super::n10_s1_tests::passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    super::n10_s1_tests::store_ready_as_before(&lab.missions, &lab.id);
    let martor = lab.dir.path().join("martor-b2.txt");
    git(&lab.wt, &["config", "filter.x.clean", &format!("sh -c 'echo ran > \"{}\"; cat'", crate::engine_tests::sh_path(&martor))]);
    write(&lab.wt.join(".git/info/attributes").parent().map(|_| lab.main.join(".git/info/attributes")).unwrap(), "*.rs filter=x\n");
    std::thread::sleep(Duration::from_millis(1100));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n"); // same content, new mtime
    let r = lab.missions.auto_deliver(WS, &lab.id);
    println!("B2 r={:?} state={} martor={} moved={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), martor.exists(), head(&lab.main) != lab.x);
    assert!(!martor.exists(), "a filter set after the candidate was made ran at the merge; state={}", lab.state());
}

/// b3 (C7): the real shell makes the new checkout at the SAME path (derived from the branch name).
#[test]
fn rv2_b3_a_new_checkout_at_the_same_path_keeps_a_new_base() {
    let lab = lab();
    real_base(&lab);
    assert_eq!(lab.merge()["base"]["branch"], "main");
    git(&lab.main, &["worktree", "remove", "--force", lab.wt.to_str().unwrap()]);
    git(&lab.main, &["branch", "-D", "projects/worker-card"]);
    git(&lab.main, &["checkout", "-q", "-b", "dev"]);
    write(&lab.main.join("README.md"), "# dev work of the owner\n");
    git(&lab.main, &["commit", "-q", "-am", "dev work"]);
    git(&lab.main, &["worktree", "add", "-q", "-b", "projects/worker-card", lab.wt.to_str().unwrap()]);
    lab.missions.remember_merge_base(WS, &lab.id, lab.wt.to_str().unwrap(), None);
    let merge = lab.merge();
    println!("B3 base={}", json!({"branch": merge["base"]["branch"], "sha": merge["base"]["sha"]}));
    assert_eq!(merge["base"]["branch"], "dev", "the old base stands for the new checkout");
}

/// b4 (usability of C2, informational): husky 9, the agent ran `npm install`, which wrote in W
/// the same stubs the owner has in F.
#[test]
fn rv2_b4_husky_stubs_identical_to_the_owners_are_not_a_change() {
    let lab = lab();
    git(&lab.main, &["config", "core.hooksPath", ".husky/_"]);
    write(&lab.main.join(".husky/_/.gitignore"), "*\n");
    write(&lab.main.join(".husky/_/pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.main.join(".husky/_/pre-commit"));
    real_base(&lab);
    write(&lab.wt.join(".husky/_/.gitignore"), "*\n");
    write(&lab.wt.join(".husky/_/pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.wt.join(".husky/_/pre-commit"));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("B4 state={} held={:?}", lab.state(), lab.held());
    assert_eq!(lab.state(), "delivered");
}
