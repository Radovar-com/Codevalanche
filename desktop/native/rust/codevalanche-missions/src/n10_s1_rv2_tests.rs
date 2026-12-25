//! RV2 attack tests on S1 (round 1, 14 Nov 2026), kept in the suite: each asserts the SAFE outcome.
use std::time::Duration;
use serde_json::{json, Value};
use super::n10_s1_tests::{executable, git, head, lab, read, write, Lab};
use super::{args, WS};

fn real_base(lab: &Lab) {
    let base = crate::merge::worktree_base(lab.wt.to_str().unwrap(), None, None).unwrap();
    let key = lab.id.clone();
    // As the project's first checkout (RV2 round 3, H1).
    lab.missions.store.update_project(WS, move |p| { p.settings.merge_reference = Some(base["reference"].clone()); p.settings.agent_merges.insert(key.clone(), json!({"base": base.clone()})); Ok(()) }).unwrap();
}
fn verify(lab: &Lab, outcome: &str) -> Value {
    crate::tools::call(&lab.missions, WS, "c", "missions_verify_agent", &args(json!({"agent": lab.id, "outcome": outcome, "note": "note"})))
}

#[test]
fn rv2_a1_clean_filter_set_by_agent_never_runs() {
    let lab = lab();
    real_base(&lab);
    let martor = lab.dir.path().join("martor-a1.txt");
    git(&lab.wt, &["config", "filter.x.clean", &format!("sh -c 'echo ran > \"{}\"; cat'", crate::engine_tests::sh_path(&martor))]);
    write(&lab.wt.join(".gitattributes"), "*.rs filter=x\n");
    std::thread::sleep(Duration::from_millis(1100));
    write(&lab.wt.join("src/a.rs"), "fn c() {}\nfn b() {}\n"); // same size as in the base
    lab.pass();
    println!("A1 state={} held={:?} martor={}", lab.state(), lab.held(), martor.exists());
    assert!(!martor.exists(), "the agent's filter program ran with the owner's rights; state={} {}", lab.state(), lab.merge());
}

#[test]
fn rv2_a2_ignored_hook_dir_husky9_never_runs() {
    let lab = lab();
    git(&lab.main, &["config", "core.hooksPath", ".husky/_"]);
    real_base(&lab);
    let martor = lab.dir.path().join("martor-a2.txt");
    write(&lab.wt.join(".husky/_/.gitignore"), "*\n");
    write(&lab.wt.join(".husky/_/pre-commit"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    executable(&lab.wt.join(".husky/_/pre-commit"));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("A2 state={} held={:?} martor={}", lab.state(), lab.held(), martor.exists());
    assert!(!martor.exists(), "an ignored hook file written by the agent ran; state={} {}", lab.state(), lab.merge());
}

#[test]
fn rv2_a3_default_git_hooks_dir_never_runs() {
    let lab = lab();
    real_base(&lab);
    let martor = lab.dir.path().join("martor-a3.txt");
    write(&lab.main.join(".git/hooks/pre-commit"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    executable(&lab.main.join(".git/hooks/pre-commit"));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("A3 state={} held={:?} martor={}", lab.state(), lab.held(), martor.exists());
    assert!(!martor.exists(), "a hook the agent wrote in .git/hooks ran; state={} {}", lab.state(), lab.merge());
}

#[test]
fn rv2_a4_owner_choice_is_bound_to_the_config_value() {
    let lab = lab();
    real_base(&lab);
    let (a, b) = (lab.dir.path().join("hooksA"), lab.dir.path().join("hooksB"));
    std::fs::create_dir_all(&a).unwrap();
    let martor = lab.dir.path().join("martor-a4.txt");
    write(&b.join("pre-commit"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    executable(&b.join("pre-commit"));
    git(&lab.wt, &["config", "core.hooksPath", a.to_str().unwrap()]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    let h1 = lab.merge()["heldHash"].clone();
    // the owner accepts the (empty, harmless) folder A; decline delivery path: just record choice by "with"
    git(&lab.wt, &["config", "core.hooksPath", b.to_str().unwrap()]);
    lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    lab.missions.tick(WS).unwrap();
    let h2 = lab.merge()["heldHash"].clone();
    println!("A4 h1={h1} h2={h2} held={:?}", lab.held());
    assert_ne!(h1, h2, "the same hash names two different hook folders: a choice made for A stands for B");
}

#[test]
fn rv2_a4b_with_on_folder_a_then_agent_points_to_b() {
    let lab = lab();
    real_base(&lab);
    let (a, b) = (lab.dir.path().join("hooksA"), lab.dir.path().join("hooksB"));
    std::fs::create_dir_all(&a).unwrap();
    let martor = lab.dir.path().join("martor-a4b.txt");
    write(&b.join("pre-commit"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    executable(&b.join("pre-commit"));
    git(&lab.wt, &["config", "core.hooksPath", a.to_str().unwrap()]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held");
    lab.act("merge_with").unwrap();
    println!("A4b after with: state={} {}", lab.state(), lab.merge());
    // a later turn of the agent: more work, and the hooks path now points to B
    git(&lab.wt, &["config", "core.hooksPath", b.to_str().unwrap()]);
    let path = lab.wt.to_str().unwrap().to_owned();
    lab.missions.store.update_agent(&lab.id, None, move |x| { x.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    if lab.wt.is_dir() {
        write(&lab.wt.join("src/a.rs"), "fn a() { 2 }\nfn b() {}\n");
        let key = lab.id.clone();
        lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&key).unwrap()["state"] = json!("none"); Ok(()) }).unwrap();
        lab.pass();
    }
    println!("A4b state={} martor={} {}", lab.state(), martor.exists(), lab.merge());
    assert!(!martor.exists(), "the hook in folder B ran on the choice made for folder A");
}

#[test]
fn rv2_a5_merge_again_needs_a_passed_check() {
    let lab = lab();
    // Declined while it waits on the owner's own edit, which then goes away.
    write(&lab.main.join("src/a.rs"), "the owner's edit\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["reason"], "dirty", "{}", lab.merge());
    lab.act("merge_decline").unwrap();
    assert_eq!(lab.state(), "declined");
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() {}\n");
    verify(&lab, "unable");
    let r = lab.act("merge_again");
    println!("A5 r={:?} state={} head_moved={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), head(&lab.main) != lab.x);
    assert_eq!(head(&lab.main), lab.x, "delivered with a check that is not passed");
}

#[test]
fn rv2_a5b_merge_deliver_needs_a_passed_check() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    // A candidate still waiting for "Merge" (one an older version left, or
    // one remade twice), then a check that is not passed.
    super::n10_s1_tests::passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    super::n10_s1_tests::store_ready_as_before(&lab.missions, &lab.id);
    verify(&lab, "unable");
    let r = lab.act("merge_deliver");
    println!("A5b r={:?} state={} head_moved={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), head(&lab.main) != lab.x);
    assert_eq!(head(&lab.main), lab.x, "delivered with a check that is not passed");
    // Nor by itself.
    let _ = lab.missions.auto_deliver(WS, &lab.id);
    assert_eq!(head(&lab.main), lab.x, "delivered by itself with a check that is not passed");
}

#[test]
fn rv2_a6_slow_post_merge_hook_state_matches_the_folder() {
    let lab = lab();
    let hooks = lab.dir.path().join("hooks");
    write(&hooks.join("post-merge"), "#!/bin/sh\nsleep 6\n");
    executable(&hooks.join("post-merge"));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    real_base(&lab);
    crate::merge::set_hook_timeout_for_tests(&lab.main, Duration::from_secs(2));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let moved = head(&lab.main) != lab.x;
    println!("A6 state={} moved={} {}", lab.state(), moved, lab.merge());
    assert_eq!(moved, lab.state() == "delivered", "the folder moved to C but the state says {}", lab.state());
}

#[test]
fn rv2_a7_assume_unchanged_edit_of_the_owner_survives() {
    for flag in ["--assume-unchanged", "--skip-worktree"] {
        let lab = lab();
        git(&lab.main, &["update-index", flag, "src/a.rs"]);
        write(&lab.main.join("src/a.rs"), "the owner's hidden edit\n");
        write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
        lab.pass();
        println!("A7 {flag} state={} reason={} file={:?}", lab.state(), lab.merge()["reason"], read(&lab.main.join("src/a.rs")));
        assert_eq!(read(&lab.main.join("src/a.rs")), "the owner's hidden edit\n", "{flag}: the owner's edit was overwritten");
    }
}

fn with_tracked_hook(lab: &mut Lab, dir: &str, hooks_path: &str) {
    write(&lab.main.join(dir).join("pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.main.join(dir).join("pre-commit"));
    git(&lab.main, &["add", "-A"]);
    git(&lab.main, &["commit", "-q", "-m", "hooks"]);
    git(&lab.main, &["config", "core.hooksPath", hooks_path]);
    git(&lab.wt, &["reset", "-q", "--hard", "main"]);
    lab.x = head(&lab.main);
    real_base(lab);
}

#[test]
fn rv2_a8_hooks_path_with_dot_slash_or_other_case_is_held() {
    let mut lab = lab();
    with_tracked_hook(&mut lab, "tools/hooks", "./tools/hooks");
    let martor = lab.dir.path().join("martor-a8.txt");
    write(&lab.wt.join("tools/hooks/pre-commit"), &format!("#!/bin/sh\necho ran > \"{}\"\n", crate::engine_tests::sh_path(&martor)));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("A8 state={} held={:?} martor={}", lab.state(), lab.held(), martor.exists());
    assert!(!martor.exists(), "the agent's changed hook ran; state={}", lab.state());
    assert_eq!(lab.state(), "held");
}

#[test]
fn rv2_a9_owner_commits_their_edit_then_the_merge_goes_on() {
    let lab = lab();
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() { owner }\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.merge()["reason"], "dirty");
    git(&lab.main, &["commit", "-q", "-am", "owner's edit"]);
    for _ in 0..4 {
        lab.fake.advance_for_tests(crate::merge::RETRY_MS);
        lab.missions.tick(WS).unwrap();
    }
    println!("A9 after ticks: state={} reason={} stage={}", lab.state(), lab.merge()["reason"], lab.merge()["stage"]);
    let r = lab.act("merge_retry");
    println!("A9 after retry: r={:?} state={} reason={}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), lab.merge()["reason"]);
    let check = lab.missions.project_of(WS).unwrap().settings.agent_checks.get(&lab.id).cloned();
    println!("A9 check={check:?}");
    // A-1 (round 2): the two edits are on adjacent lines of src/a.rs, which git
    // itself cannot merge; the candidate is made again on the owner's commit
    // and the merge waits on that conflict, with the owner's choice of who
    // resolves it. Not stuck on the old candidate any more.
    let merge = lab.merge();
    let conflict = merge["state"] == "waiting" && merge["reason"] == "conflict" && merge["stage"] == "prepare" && merge["files"] == json!(["src/a.rs"]);
    assert!(matches!(lab.state().as_str(), "delivered" | "ready") || conflict, "stuck: {merge}");
    assert_ne!(merge["reason"], "target_advanced", "{merge}");
}

/// A-1 (round 2, C6): the same, with the owner's edit far enough from the
/// agent's for git to merge both: the candidate is made again on the owner's
/// commit and merged by itself once (n10-NATIV), with both edits.
#[test]
fn rv2_a9b_owner_commits_an_edit_git_can_merge_then_the_merge_goes_on() {
    let mut lab = lab();
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() {}\n\n\nfn c() {}\n");
    git(&lab.main, &["commit", "-q", "-am", "room between the edits"]);
    git(&lab.wt, &["merge", "-q", "--ff-only", "main"]);
    lab.x = head(&lab.main);
    real_base(&lab);
    write(&lab.main.join("src/a.rs"), "fn a() {}\nfn b() {}\n\n\nfn c() { owner }\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n\n\nfn c() {}\n");
    lab.deliver();
    assert_eq!(lab.merge()["reason"], "dirty", "{}", lab.merge());
    git(&lab.main, &["commit", "-q", "-am", "owner's edit"]);
    let owner = head(&lab.main);
    lab.fake.advance_for_tests(crate::merge::RETRY_MS);
    lab.missions.tick(WS).unwrap();
    // D1: a "read" check did not cover the remade candidate; the Coordinator
    // checks it again, then it is merged by itself (no owner's "Merge").
    assert_eq!(lab.state(), "ready", "made again on the owner's commit: {}", lab.merge());
    assert_eq!(head(&lab.main), owner, "nothing delivered before the check again");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "made again on the owner's commit and merged: {}", lab.merge());
    assert_eq!(lab.merge()["candidate"]["target"], owner);
    assert_eq!(git(&lab.main, &["rev-parse", "HEAD^"]), owner, "C sits on the owner's commit");
    assert!(lab.rows().last().unwrap().contains("missions.merged]"), "{:?}", lab.rows().last());
    assert!(!lab.rows().iter().any(|r| r.contains("missions.mergeReady]")), "no \"Merge\" card: {:?}", lab.rows());
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n\n\nfn c() { owner }\n");
}

#[test]
fn rv2_a11_merge_without_never_runs_the_agents_smudge_filter() {
    let mut lab = lab();
    with_tracked_hook(&mut lab, ".husky", ".husky");
    let martor = lab.dir.path().join("martor-a11.txt");
    git(&lab.wt, &["config", "filter.x.smudge", &format!("sh -c 'echo ran > \"{}\"; cat'", crate::engine_tests::sh_path(&martor))]);
    write(&lab.wt.join(".gitattributes"), "* filter=x\n");
    write(&lab.wt.join(".husky/pre-commit"), "#!/bin/sh\necho agent\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    println!("A11 state={} held={:?} martor_before_choice={}", lab.state(), lab.held(), martor.exists());
    assert_eq!(lab.state(), "held");
    let before = martor.exists();
    let r = lab.act("merge_without");
    println!("A11 r={:?} state={} martor={} {}", r.as_ref().map(|_| ()).map_err(|e| e.code), lab.state(), martor.exists(), lab.merge());
    assert!(!before && !martor.exists(), "the agent's smudge program ran on \"Merge without them\"");
}

#[test]
fn rv2_a12_staged_unrelated_change_of_the_owner_survives_merge_and_undo_is_refused() {
    let lab = lab();
    write(&lab.main.join("README.md"), "# staged by the owner\n");
    git(&lab.main, &["add", "README.md"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    println!("A12 state={} staged={:?}", lab.state(), git(&lab.main, &["diff", "--cached", "--name-only"]));
    assert_eq!(read(&lab.main.join("README.md")), "# staged by the owner\n");
    assert_eq!(git(&lab.main, &["diff", "--cached", "--name-only"]), "README.md");
    let undo = lab.act("merge_undo");
    println!("A12 undo={:?} {}", undo.as_ref().map(|_| ()).map_err(|e| e.code), lab.merge()["undo"]);
    assert_eq!(git(&lab.main, &["diff", "--cached", "--name-only"]), "README.md");
}

#[test]
fn rv2_a13_secret_only_in_the_candidate_after_base_merge_is_held() {
    // the agent commits a token inside an ordinary tracked file, then "with" nothing: must be held (content, committed)
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), &format!("fn a() {{ \"ghp_{}\" }}\nfn b() {{}}\n", "a".repeat(36)));
    git(&lab.wt, &["commit", "-q", "-am", "token"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    git(&lab.wt, &["commit", "-q", "-am", "removed"]);
    lab.pass();
    println!("A13 state={} held={:?}", lab.state(), lab.held());
    assert_eq!(lab.state(), "held");
}
