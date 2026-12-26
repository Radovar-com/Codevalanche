//! n10-S1 tests that need the new API (the recorded git commands, the base
//! kept when the agent's checkout is made, the runtime's "admitted" answer,
//! the hook time limit). Not compilable on the code from before S1: "API nou".

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::json;

use super::n10_s1_tests::{executable, git, head, lab, read, write, Lab};
use super::WS;

/// Keeps the base the way the engine does when it makes the checkout (K5.1),
/// as the project's first checkout: the owner's setup before it is the
/// project's reference (RV2 round 3, H1).
fn kept(lab: &Lab) {
    lab.missions.store.update_project(WS, { let id = lab.id.clone(); move |p| { p.settings.agent_merges.remove(&id); p.settings.merge_reference = None; Ok(()) } }).unwrap();
    lab.missions.remember_merge_base(WS, &lab.id, lab.wt.to_str().unwrap(), None);
    assert!(lab.merge()["base"]["hookDirs"].is_object(), "{}", lab.merge());
    assert!(lab.missions.project_of(WS).unwrap().settings.merge_reference.as_ref().is_some_and(|r| r["execW"].is_object()));
}

fn canon(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// The git commands this module ran in `dir` since `from`.
fn commands_in(dir: &Path, from: usize) -> Vec<Vec<String>> {
    let dir = canon(dir);
    crate::merge::git_log().lock().unwrap()[from..].iter().filter(|(d, _)| canon(d) == dir).map(|(_, a)| a.clone()).collect()
}

fn log_len() -> usize {
    crate::merge::git_log().lock().unwrap().len()
}

/// A command that can run no hook: the hooks path is the app's empty
/// folder, or it only reads settings (`git config`, `git var`, `rev-parse`).
fn runs_no_hook(args: &[String]) -> bool {
    args.first().map(String::as_str) == Some("--no-optional-locks")
}

#[test]
fn n10_s1_17_no_forbidden_git_in_main_folder() {
    let from = log_len();
    let mut folders = Vec::new();
    // Delivered, then undone.
    let lab1 = lab();
    write(&lab1.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab1.deliver();
    lab1.act("merge_undo").unwrap();
    folders.push(lab1.main.clone());
    // Waiting on a dirty file, a collision, a conflict, a refusing hook, held files.
    let lab2 = lab();
    write(&lab2.main.join("src/a.rs"), "owner\n");
    write(&lab2.main.join("notes.txt"), "owner\n");
    write(&lab2.wt.join("src/a.rs"), "agent\n");
    write(&lab2.wt.join("notes.txt"), "agent\n");
    lab2.deliver();
    folders.push(lab2.main.clone());
    let lab3 = lab();
    write(&lab3.main.join("src/a.rs"), "fn a() { owner }\nfn b() {}\n");
    git(&lab3.main, &["commit", "-q", "-am", "Y"]);
    write(&lab3.wt.join("src/a.rs"), "fn a() { agent }\nfn b() {}\n");
    lab3.pass();
    folders.push(lab3.main.clone());
    let lab4 = lab();
    let hooks = lab4.dir.path().join("hooks");
    write(&hooks.join("pre-commit"), "#!/bin/sh\nexit 1\n");
    executable(&hooks.join("pre-commit"));
    git(&lab4.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    write(&lab4.wt.join("src/a.rs"), "x\n");
    lab4.pass();
    folders.push(lab4.main.clone());
    let lab5 = lab();
    // A protected file alone is unverifiable. Exercise the owner's
    // "without" action with a real change that can still be delivered.
    write(&lab5.wt.join(".env"), "K=1\n");
    write(&lab5.wt.join("result.txt"), "verified\n");
    lab5.pass();
    assert_eq!(lab5.state(), "held", "{}", lab5.merge());
    lab5.act("merge_without").unwrap();
    assert_eq!(lab5.state(), "delivered", "{}", lab5.merge());
    assert_eq!(read(&lab5.main.join("result.txt")), "verified\n");
    assert!(!lab5.main.join(".env").exists());
    folders.push(lab5.main.clone());
    let forbidden = |args: &[String]| {
        args.iter().any(|a| matches!(a.as_str(), "--abort" | "--hard" | "clean" | "stash" | "--no-verify"))
            || args.windows(2).any(|w| (w[0] == "checkout" && w[1] == "-f") || (w[0] == "add" && w[1] == "-A"))
    };
    let mut seen = 0;
    for folder in &folders {
        for args in commands_in(folder, from) {
            seen += 1;
            assert!(!forbidden(&args), "forbidden in F: {args:?}");
        }
    }
    assert!(seen > 20, "the recorder saw the commands: {seen}");
}

#[cfg(unix)]
#[test]
fn n10_s1_23_agent_hook_never_runs() {
    let lab = lab();
    write(&lab.main.join(".husky/pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.main.join(".husky/pre-commit"));
    git(&lab.main, &["add", ".husky"]);
    git(&lab.main, &["commit", "-q", "-m", "husky"]);
    git(&lab.main, &["config", "core.hooksPath", ".husky"]);
    git(&lab.wt, &["merge", "-q", "main"]);
    kept(&lab);
    let witness = lab.dir.path().join("martor.txt");
    let evil = format!("#!/bin/sh\necho ran >> '{}'\nexit 0\n", crate::engine_tests::sh_path(&witness));
    for hook in ["pre-commit", "post-index-change", "post-checkout", "reference-transaction"] {
        write(&lab.wt.join(".husky").join(hook), &evil);
        executable(&lab.wt.join(".husky").join(hook));
    }
    write(&lab.wt.join("left.txt"), "uncommitted\n");
    let from = log_len();
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    assert!(lab.held().contains(&(".husky/pre-commit".into(), "hooks".into())), "{:?}", lab.held());
    assert!(!witness.exists(), "the agent's hook never ran");
    assert!(!lab.wt.join("martor.txt").exists() && !lab.main.join("martor.txt").exists());
    let mut commands = commands_in(&lab.wt, from);
    commands.extend(commands_in(&lab.main, from));
    assert!(!commands.is_empty());
    for args in commands {
        assert!(runs_no_hook(&args), "a command that can run a hook: {args:?}");
    }
}

#[cfg(unix)]
#[test]
fn n10_s1_24_changed_hooks_path_is_held() {
    let lab = lab();
    kept(&lab);
    let outside = lab.dir.path().join("afara");
    let witness = lab.dir.path().join("martor.txt");
    write(&outside.join("pre-commit"), &format!("#!/bin/sh\necho ran > '{}'\n", crate::engine_tests::sh_path(&witness)));
    executable(&outside.join("pre-commit"));
    write(&outside.join("post-index-change"), &format!("#!/bin/sh\necho ran > '{}'\n", crate::engine_tests::sh_path(&witness)));
    executable(&outside.join("post-index-change"));
    git(&lab.wt, &["config", "core.hooksPath", "../afara"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    // RV2 C4: the row shows the value the owner is choosing on.
    assert!(lab.held().contains(&("git config core.hooksPath = ../afara".into(), "hooks".into())), "{:?}", lab.held());
    assert!(!witness.exists());
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_28_admitted_turn_blocks_delivery() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let conversation = lab.missions.store.agent(&lab.id).unwrap().unwrap().conversation_id;
    lab.fake.w().admitted.push(conversation);
    lab.pass();
    assert_eq!(head(&lab.main), lab.x, "nothing delivered");
    let check = lab.missions.project_of(WS).unwrap().settings.agent_checks.get(&lab.id).cloned();
    assert!(check.as_ref().is_none_or(|c| c["outcome"] != "passed"), "the check is stale: {check:?}");
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("none".into(), json!("stale")));
}

#[test]
fn n10_s1_28b_unknown_runtime_answer_never_delivers() {
    // A host that cannot answer (the default): "Merge" refuses, nothing moves.
    struct Mute(super::Fake);
    impl crate::engine::Ports for Mute {
        fn now_ms(&self) -> i64 { self.0.now_ms() }
        fn create_conversation(&self, p: &crate::Project, t: &str, k: &str) -> crate::MissionsResult<String> { self.0.create_conversation(p, t, k) }
        fn create_worktree(&self, p: &crate::Project, c: &str) -> crate::MissionsResult<String> { self.0.create_worktree(p, c) }
        fn start_run(&self, p: &crate::Project, s: &crate::RunStart) -> crate::MissionsResult<String> { self.0.start_run(p, s) }
        fn observe(&self, r: &str) -> Option<crate::Observation> { self.0.observe(r) }
        fn steer(&self, r: &str, m: &str) -> bool { self.0.steer(r, m) }
        fn cancel(&self, r: &str) { self.0.cancel(r) }
        fn post(&self, p: &crate::Project, id: &str, b: &str) -> crate::MissionsResult<()> { self.0.post(p, id, b) }
        fn append_memory(&self, p: &crate::Project, f: &str, l: &str) -> crate::MissionsResult<String> { self.0.append_memory(p, f, l) }
    }
    let lab = lab();
    let missions = crate::Missions::new(lab.missions.store.clone(), std::sync::Arc::new(Mute(lab.fake.clone())));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    crate::tools::call(&missions, WS, "c", "missions_verify_agent", &super::args(json!({"agent": lab.id, "outcome": "passed", "note": "green", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(lab.state(), "ready", "{}", lab.merge());
    let refused = missions.task_action(WS, &lab.id, None, "merge_deliver", None).unwrap_err();
    assert_eq!(refused.code, "projects_merge_runtime_unknown");
    assert_eq!(head(&lab.main), lab.x);
    assert_eq!(lab.state(), "ready");
}

#[cfg(unix)]
#[test]
fn n10_s1_31_hook_timeout_fails_delivery() {
    let lab = lab();
    crate::merge::set_hook_timeout_for_tests(&lab.main, Duration::from_secs(2));
    let hooks = lab.dir.path().join("hooks");
    let pid = lab.dir.path().join("hook.pid");
    write(&hooks.join("pre-commit"), &format!("#!/bin/sh\necho $$ > '{}'\nsleep 60\n", crate::engine_tests::sh_path(&pid)));
    executable(&hooks.join("pre-commit"));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    super::n10_s1_tests::owner_setup_kept(&lab.missions, &lab.id, &lab.wt); // the owner's hooks, from before the agent
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let before = head(&lab.wt);
    let started = std::time::Instant::now();
    lab.pass();
    assert!(started.elapsed() < Duration::from_secs(20));
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("failed".into(), json!("hook_timeout")), "{}", lab.merge());
    let hook = read(&pid).trim().to_owned();
    std::thread::sleep(Duration::from_millis(300));
    let state = std::fs::read_to_string(format!("/proc/{hook}/status")).ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("State:")).map(|l| l.split_whitespace().nth(1).unwrap_or("").to_owned()));
    assert!(state.is_none() || state.as_deref() == Some("Z"), "the hook's process is gone: {state:?}");
    assert_eq!(head(&lab.wt), before);
    assert_eq!(git(&lab.wt, &["diff", "--cached", "--name-only"]), "", "the index is put back");
}

// ---- The settings that start programs (integrator, R13, 14 Nov 2026): one
// test per family; each, changed by the agent after the base was kept, is held.

fn exec_setting_is_held(key: &str, value: &str) {
    let lab = lab();
    kept(&lab);
    git(&lab.wt, &["config", key, value]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{key}: {}", lab.merge());
    let name = format!("git config {} = {value}", key.to_ascii_lowercase());
    assert!(lab.held().iter().any(|(p, w)| *p == name && w == "hooks"), "{key}: {:?}", lab.held());
    assert_eq!(head(&lab.main), lab.x);
}

#[test]
fn n10_s1_x1_fsmonitor_setting_is_held() {
    exec_setting_is_held("core.fsmonitor", "./fsm.sh");
}

#[test]
fn n10_s1_x2_filter_setting_is_held() {
    exec_setting_is_held("filter.evil.clean", "sh evil.sh");
}

#[test]
fn n10_s1_x3_textconv_setting_is_held() {
    exec_setting_is_held("diff.evil.textconv", "sh evil.sh");
}

#[test]
fn n10_s1_x4_gpg_program_setting_is_held() {
    exec_setting_is_held("gpg.program", "./evil.sh");
}

#[test]
fn n10_s1_x5_ssh_command_setting_is_held() {
    exec_setting_is_held("core.sshCommand", "./evil.sh");
}

#[test]
fn n10_s1_x6_diff_external_setting_is_held() {
    exec_setting_is_held("diff.external", "./evil.sh");
}

#[test]
fn n10_s1_x7_gitattributes_filter_line_is_held() {
    let lab = lab();
    kept(&lab);
    write(&lab.wt.join(".gitattributes"), "*.rs filter=evil\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    assert!(lab.held().contains(&(".gitattributes".into(), "hooks".into())));
    // A .gitattributes line that starts nothing is ordinary work.
    let lab = super::n10_s1_tests::lab();
    kept(&lab);
    write(&lab.wt.join(".gitattributes"), "*.rs text eol=lf\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

#[test]
fn n10_s1_x8_owner_settings_kept_at_the_base_are_not_held() {
    let lab = lab();
    git(&lab.main, &["config", "filter.lfs.clean", "git-lfs clean -- %f"]);
    kept(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

#[cfg(unix)]
#[test]
fn n10_s1_x9_without_the_hooks_puts_them_back_and_delivers() {
    let lab = lab();
    write(&lab.main.join(".husky/pre-commit"), "#!/bin/sh\nexit 0\n");
    executable(&lab.main.join(".husky/pre-commit"));
    git(&lab.main, &["add", ".husky"]);
    git(&lab.main, &["commit", "-q", "-m", "husky"]);
    git(&lab.main, &["config", "core.hooksPath", ".husky"]);
    git(&lab.wt, &["merge", "-q", "main"]);
    kept(&lab);
    let x = head(&lab.main);
    let witness = lab.dir.path().join("martor.txt");
    write(&lab.wt.join(".husky/pre-commit"), &format!("#!/bin/sh\necho ran > '{}'\n", crate::engine_tests::sh_path(&witness)));
    executable(&lab.wt.join(".husky/pre-commit"));
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.merge()["reason"], "hooks");
    lab.act("merge_without").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert!(!witness.exists(), "the agent's hook never ran");
    assert_eq!(read(&lab.main.join(".husky/pre-commit")), "#!/bin/sh\nexit 0\n", "the base hook stays");
    assert_eq!(read(&lab.main.join("src/a.rs")), "fn a() { 1 }\nfn b() {}\n");
    assert_eq!(git(&lab.main, &["rev-list", "--count", &format!("{x}..HEAD")]), "1");
    let git_dir = git(&lab.wt, &["rev-parse", "--path-format=absolute", "--git-dir"]);
    let saved = std::fs::read_dir(&git_dir).unwrap().filter_map(Result::ok).any(|e| e.file_name().to_string_lossy().starts_with("codevalanche-held-") && e.path().join("agent.patch").exists());
    assert!(saved, "the agent's version is kept as a .patch");
}

#[test]
fn n10_s1_x10_held_rules_live_in_the_data_file() {
    // merge.rs keeps its steps in merge/*.rs (28 Nov 2026): the rules belong in data in all of them.
    let source = [include_str!("merge.rs"), include_str!("merge/git_process.rs"), include_str!("merge/step0.rs"), include_str!("merge/undo.rs")].concat();
    for literal in ["\".husky/\"", "\"*.pem\"", "\"ghp_\"", "\"node_modules\"", "\"id_rsa\""] {
        assert!(!source.contains(literal), "{literal} is a rule: it belongs in data/held_paths.json");
    }
    let data: serde_json::Value = serde_json::from_str(include_str!("data/held_paths.json")).unwrap();
    assert_eq!(data["sizeBytes"].as_u64(), Some(crate::merge::HELD_SIZE_BYTES));
    assert!(data["buildOutput"]["dirs"].as_array().unwrap().contains(&json!("_build")));
}

/// The hotfix test `a_branch_that_changes_git_hooks_is_held_and_its_hook_never_runs`
/// is `#[cfg(unix)]`; the same behavior on Windows (integrator, R13).
#[cfg(windows)]
#[test]
fn n10_s1_w1_hooks_held_and_never_run_on_windows() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = super::n10_s1_tests::repo(dir.path());
    write(&main.join(".husky").join("pre-commit"), "#!/bin/sh\nexit 0\n");
    git(&main, &["add", ".husky"]);
    git(&main, &["commit", "-q", "-m", "husky"]);
    git(&main, &["config", "core.hooksPath", ".husky"]);
    git(&worktree, &["merge", "-q", "main"]);
    // Record the owner's real setup before the agent changes any hook.
    let base = crate::merge::worktree_base(worktree.to_str().unwrap(), None, None).unwrap();
    let witness = dir.path().join("witness");
    let evil = format!("#!/bin/sh\ntouch '{}'\nexit 0\n", witness.display().to_string().replace('\\', "/"));
    for hook in ["pre-commit", "pre-merge-commit", "post-merge", "post-index-change"] {
        write(&worktree.join(".husky").join(hook), &evil);
    }
    let (before_main, before_branch) = (head(&main), head(&worktree));
    assert!(matches!(crate::merge::prepare(worktree.to_str().unwrap(), "Hooks", Some(&base), &json!({})), crate::merge::GitMerge::Held { reason: "hooks", .. }));
    assert_eq!((head(&main), head(&worktree)), (before_main.clone(), before_branch));
    assert!(!witness.exists(), "the agent's hook never ran");
    let empty = dir.path().join("no-hooks");
    std::fs::create_dir_all(&empty).unwrap();
    let off = format!("core.hooksPath={}", empty.display());
    git(&worktree, &["-c", &off, "add", ".husky"]);
    git(&worktree, &["-c", &off, "commit", "-q", "-m", "hooks"]);
    assert!(matches!(crate::merge::prepare(worktree.to_str().unwrap(), "Hooks", Some(&base), &json!({})), crate::merge::GitMerge::Held { reason: "hooks", .. }));
    assert_eq!(head(&main), before_main);
    assert!(!witness.exists(), "the agent's hook never ran");
}

/// The owner's list (`missions_list_agents`) says what each new merge state
/// needs from the owner; a waiting merge retries by itself until it is stuck.
#[test]
fn n10_s1_x11_the_owner_list_names_what_each_merge_state_needs() {
    use crate::model::AgentState;
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = super::setup(&dir);
    let started = super::start(&missions, "call_1", 8);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    let cases = [
        (json!({"state": "ready"}), "needs_owner", Some("merge_ready")),
        (json!({"state": "held", "reason": "secret"}), "needs_owner", Some("merge_held")),
        (json!({"state": "waiting", "reason": "conflict"}), "needs_owner", Some("merge_conflict_choice")),
        (json!({"state": "waiting", "reason": "identity"}), "needs_owner", Some("git_identity")),
        (json!({"state": "waiting", "reason": "dirty", "stuckCard": 1}), "needs_owner", Some("merge_stuck")),
        (json!({"state": "waiting", "reason": "dirty"}), "working", None),
        (json!({"state": "failed", "reason": "hook"}), "needs_owner", Some("merge_failed")),
        (json!({"state": "delivered"}), "can_close", None),
    ];
    for (id, (merge, _, _)) in ids.iter().zip(cases.iter()) {
        let (id, merge) = (id.clone(), merge.clone());
        missions.store.update_agent(&id, None, |a| { a.state = AgentState::Idle; a.waiting_reason = None; Ok(()) }).unwrap();
        missions.store.update_project(WS, move |p| {
            p.settings.agent_checks.insert(id.clone(), json!({"outcome": "passed", "round": 1}));
            p.settings.agent_merges.insert(id, merge);
            Ok(())
        }).unwrap();
    }
    let listed = crate::tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    for (id, (merge, group, need)) in ids.iter().zip(cases.iter()) {
        let row = listed["agents"].as_array().unwrap().iter().find(|a| a["id"] == id.as_str()).unwrap();
        assert_eq!(row["group"], *group, "{merge} {row}");
        assert_eq!(row["ownerNeed"], need.map_or(serde_json::Value::Null, |n| json!(n)), "{merge} {row}");
    }
}

// ---- Round 2, after RV2 (14 Nov 2026): C7, C11, C14, C15.

/// RV2 C7: a new checkout of the agent (here another folder, made when F is
/// on another branch; `rv2_b3` covers the same folder) is a new base; the old
/// one's choices do not carry over.
#[test]
fn n10_s1_rv2_c7_a_new_checkout_keeps_a_new_base() {
    let lab = lab();
    kept(&lab);
    assert_eq!(lab.merge()["base"]["branch"], "main");
    let key = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&key).unwrap()["choices"] = json!({"h": "with"}); Ok(()) }).unwrap();
    // F on `dev` with a commit of the owner, and a new checkout made from it.
    git(&lab.main, &["checkout", "-q", "-b", "dev"]);
    write(&lab.main.join("README.md"), "# dev work of the owner\n");
    git(&lab.main, &["commit", "-q", "-am", "dev work"]);
    let second = lab.dir.path().join("wt-card-2");
    git(&lab.main, &["worktree", "add", "-q", "-b", "projects/worker-card-2", second.to_str().unwrap()]);
    lab.missions.remember_merge_base(WS, &lab.id, second.to_str().unwrap(), None);
    let merge = lab.merge();
    assert_eq!(merge["base"]["branch"], "dev", "{merge}");
    assert_eq!(merge["base"]["sha"], head(&lab.main));
    assert_eq!(merge["base"]["worktree"], second.to_str().unwrap());
    assert!(merge.get("choices").is_none(), "no choice of the old checkout stands: {merge}");
}

/// RV2 C11: the direct path (`passed` in the tool call, not the poll) runs
/// the owner's slow hook without holding the engine's lock.
#[test]
fn n10_s1_rv2_c11_slow_hook_on_the_direct_passed_path_does_not_block_engine() {
    let lab = lab();
    let hooks = lab.dir.path().join("hooks");
    write(&hooks.join("pre-commit"), "#!/bin/sh\nsleep 3\nexit 0\n");
    executable(&hooks.join("pre-commit"));
    git(&lab.main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    kept(&lab);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n"); // left uncommitted: step a commits it, hook on
    let waited = std::thread::scope(|scope| {
        let check = scope.spawn(|| lab.pass());
        std::thread::sleep(Duration::from_millis(800));
        let at = std::time::Instant::now();
        crate::tools::call(&lab.missions, WS, "c", "missions_read_agent", &super::args(json!({"agent": lab.id})));
        crate::tools::call(&lab.missions, WS, "c", "missions_rename_agent", &super::args(json!({"agent": lab.id, "title": "Renamed while its hook runs"})));
        let waited = at.elapsed();
        check.join().unwrap();
        waited
    });
    assert!(waited < Duration::from_secs(1), "the engine waited {waited:?} for the hook");
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
}

/// RV2 C14: build output is matched without regard to case (K5.3).
#[test]
fn n10_s1_rv2_c14_build_output_in_any_case_is_held() {
    let lab = lab();
    kept(&lab);
    // Unlike Dist/dist, this mixed-case directory does not exist in the base
    // fixture, so case-insensitive filesystems preserve the spelling tested.
    write(&lab.wt.join("BuIlD/bundle.js"), "x\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    assert!(lab.held().contains(&("BuIlD/bundle.js".into(), "build".into())), "{:?}", lab.held());
}

/// RV2 C15: a git error while delivering is a failure, never "nothing found".
#[test]
fn n10_s1_rv2_c15_unreadable_index_of_the_project_folder_fails_the_delivery() {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    // The candidate is made; the index breaks before it is delivered.
    super::n10_s1_tests::passed_while_waiting(&lab.missions, &lab.id, &lab.main);
    super::n10_s1_tests::store_ready_as_before(&lab.missions, &lab.id);
    std::fs::write(lab.main.join(".git/index"), b"not an index").unwrap();
    let _ = lab.missions.auto_deliver(WS, &lab.id);
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("failed".into(), json!("git")), "{}", lab.merge());
    assert_eq!(head(&lab.main), lab.x);
}

/// RV2 R1: what the owner accepted ("Merge with them") is the same at the
/// delivery check, so it is delivered, not held again.
#[test]
fn n10_s1_rv2_r1_settings_the_owner_accepted_are_delivered() {
    let lab = lab();
    kept(&lab);
    git(&lab.wt, &["config", "diff.x.textconv", "cat"]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(lab.state(), "held", "{}", lab.merge());
    lab.act("merge_with").unwrap();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    assert_ne!(head(&lab.main), lab.x);
}

/// RV2 R4: a hooks folder too large to read whole is never "unchanged".
#[test]
fn n10_s1_rv2_r4_a_hooks_folder_too_large_to_check_is_held() {
    let lab = lab();
    kept(&lab);
    let hooks = lab.main.join(".git/hooks/many");
    std::fs::create_dir_all(&hooks).unwrap();
    for n in 0..2001 {
        std::fs::write(hooks.join(format!("f{n}")), "x").unwrap();
    }
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!((lab.state(), lab.merge()["reason"].clone()), ("held".into(), json!("hooks")), "{}", lab.merge());
    assert!(lab.held().iter().any(|(p, _)| p.starts_with("too many files to check: ")), "{:?}", lab.held());
    assert_eq!(head(&lab.main), lab.x);
}

/// What is kept when the checkout is made never reaches the owner's screen,
/// and a kept base alone is no merge.
#[test]
fn n10_s1_the_kept_base_stays_out_of_the_owners_view() {
    let lab = lab();
    kept(&lab);
    let overview = || crate::views::overview(&lab.missions.project_of(WS).unwrap(), &lab.missions.list_agents(WS).unwrap(), false);
    assert!(overview()["tasks"][0].get("merge").is_none(), "{}", overview()["tasks"][0]);
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = overview()["tasks"][0]["merge"].clone();
    assert_eq!(merge["state"], "delivered", "{merge}");
    assert!(merge.get("base").is_none() && merge.get("choices").is_none(), "{merge}");
}
