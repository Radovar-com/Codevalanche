//! The coordinator merges verified work by itself (owner, 11 Nov 2026, option a),
//! on real git repositories: clean, conflict, a dirty project folder, no git.

use std::path::Path;
use std::process::Command;

use super::*;
use crate::merge::{worktree_base, GitMerge, RETRY_MS};

/// What the app keeps when it makes each test checkout (RV2 round 3: an
/// agent with nothing kept is never merged), by checkout folder.
fn kept() -> &'static std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, serde_json::Value>> {
    static KEPT: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, serde_json::Value>>> = std::sync::OnceLock::new();
    KEPT.get_or_init(Default::default)
}

/// The checkout as if made now (the owner's setup came before it).
fn keep_now(worktree: &Path) {
    let base = worktree_base(worktree.to_str().unwrap(), None, None).unwrap();
    kept().lock().unwrap().insert(worktree.to_path_buf(), base);
}

/// `prepare` then `deliver`, as the app makes them: against what was kept
/// when `repo` made the checkout.
fn merge_kept(worktree: &str, title: &str) -> GitMerge {
    let base = kept().lock().unwrap().get(Path::new(worktree)).cloned();
    match crate::merge::prepare(worktree, title, base.as_ref(), &serde_json::Value::Null) {
        GitMerge::Ready { branch, candidate, .. } => crate::merge::deliver(&candidate, &branch, base.as_ref()),
        other => other,
    }
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git").current_dir(dir).args(args)
        .env("GIT_AUTHOR_NAME", "T").env("GIT_AUTHOR_EMAIL", "t@localhost").env("GIT_COMMITTER_NAME", "T").env("GIT_COMMITTER_EMAIL", "t@localhost")
        .output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A project folder on `main` with one file, and an agent checkout on its own branch.
fn repo(dir: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
    let main = dir.join("shop");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    // Exact content assertions use LF in this synthetic repo on every OS.
    git(&main, &["config", "--local", "core.autocrlf", "false"]);
    // The owner's own git identity (the merge never invents one).
    git(&main, &["config", "user.name", "Owner"]);
    git(&main, &["config", "user.email", "owner@example.com"]);
    std::fs::write(main.join("checkout.txt"), "card\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "start"]);
    let worktree = dir.join("wt-card");
    git(&main, &["worktree", "add", "-q", "-b", "projects/worker-card", worktree.to_str().unwrap()]);
    keep_now(&worktree);
    (main, worktree)
}

fn head(dir: &Path) -> String {
    git(dir, &["rev-parse", "HEAD"])
}

#[test]
fn clean_work_is_merged_into_main_with_what_the_agent_left_uncommitted() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("stripe.txt"), "test mode\n").unwrap(); // never committed by the agent
    let before = head(&main);
    let outcome = merge_kept(worktree.to_str().unwrap(), "Card payment");
    assert_eq!(outcome, GitMerge::Merged { branch: "projects/worker-card".into(), target: "main".into(), before, commit: head(&main) });
    assert_eq!(std::fs::read_to_string(main.join("stripe.txt")).unwrap().trim_end(), "test mode");
    assert_eq!(git(&main, &["log", "-1", "--format=%an <%ae>"]), "Owner <owner@example.com>", "the owner's identity, never codevalanche@localhost");
    // n10-S1 (D6): one commit named after the task, on top of main, no merge commit.
    assert_eq!(git(&main, &["log", "-1", "--format=%s"]), "Card payment");
    assert_eq!(git(&main, &["rev-list", "--count", "HEAD"]), "2", "one commit over the start");
    assert_eq!(git(&main, &["status", "--porcelain"]), "");
    let again = merge_kept(worktree.to_str().unwrap(), "Card payment");
    assert!(matches!(again, GitMerge::AlreadyIn { .. }), "merged once: {again:?}");
}

#[test]
fn a_conflict_merges_nothing_and_leaves_the_folder_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("checkout.txt"), "card + apple pay\n").unwrap();
    git(&worktree, &["commit", "-q", "-am", "apple pay"]);
    std::fs::write(main.join("checkout.txt"), "card + paypal\n").unwrap();
    git(&main, &["commit", "-q", "-am", "paypal"]);
    let before = head(&main);
    let outcome = merge_kept(worktree.to_str().unwrap(), "Card payment");
    // n10-S1 (K5.2 c, K2): found in the agent's checkout, as a wait on a conflict.
    assert!(matches!(outcome, GitMerge::Conflict { branch, target, files, diffs } if branch == "projects/worker-card" && target == "main" && files == vec!["checkout.txt"] && diffs.len() == 1));
    assert_eq!(head(&main), before);
    assert_eq!(git(&main, &["status", "--porcelain"]), "", "no half merge left behind");
    assert!(!main.join(".git").join("MERGE_HEAD").exists());
}

#[test]
fn uncommitted_changes_in_the_project_folder_wait_and_no_git_or_no_own_checkout_is_nothing_to_merge() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    // n10-S1 (K5.4 c): only an uncommitted change of the owner the merge would touch makes it wait.
    std::fs::write(worktree.join("checkout.txt"), "the agent's card\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "the owner is editing\n").unwrap();
    let before = head(&main);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Card"), GitMerge::Waiting { reason: "dirty", .. }));
    assert_eq!(head(&main), before);
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "the owner is editing\n", "the owner's edit is untouched");

    let plain = dir.path().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    assert_eq!(merge_kept(plain.to_str().unwrap(), "Card"), GitMerge::NotApplicable, "not a git folder");
    assert_eq!(merge_kept(main.to_str().unwrap(), "Card"), GitMerge::NotApplicable, "the agent worked in the project folder itself");
    assert_eq!(merge_kept(dir.path().join("missing").to_str().unwrap(), "Card"), GitMerge::NotApplicable);
}

/// n10-NATIV: the passed check itself merged; no owner's "Merge" card.
fn merged_by_the_check(missions: &Missions, id: &str) {
    let merge = missions.project_of(WS).unwrap().settings.agent_merges[id].clone();
    assert_eq!(merge["state"], "delivered", "{merge}");
}

fn verified_agent(missions: &Missions, fake: &Fake, worktree: &Path) -> String {
    let started = start(missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let path = worktree.to_str().unwrap().to_owned();
    missions.store.update_agent(&id, None, move |a| {
        a.worktree_path = Some(path.clone());
        Ok(())
    }).unwrap();
    // As when the app makes the checkout (`create_worktree`).
    missions.remember_merge_base(WS, &id, worktree.to_str().unwrap(), None);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    id
}

#[test]
fn a_passed_check_merges_and_says_so_in_the_coordinator_chat_and_the_tool_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let posts = fake.w().posts.len();
    let answer = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}, "tests": 6})));
    assert_eq!(answer["check"]["merge"]["state"], "delivered", "{answer}");
    assert!(main.join("stripe.txt").exists());
    let rows: Vec<String> = fake.w().posts[posts..].iter().map(|(_, b)| b.clone()).collect();
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert!(rows[0].contains("[codevalanche:missions.merged] {") && rows[0].contains("\"target\":\"main\""), "{rows:?}");
    // The coordinator's note says it merged, not that the owner did.
    let notes: Vec<String> = missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().into_iter().map(|i| i.body).collect();
    let note = notes.iter().find(|n| n.contains("one commit on \"main\"")).unwrap_or_else(|| panic!("{notes:?}"));
    assert!(!note.contains("The owner merged"), "{note}");
    let view = crate::views::overview(&missions.project_of(WS).unwrap(), &missions.list_agents(WS).unwrap(), false);
    assert_eq!(view["tasks"][0]["merge"]["state"], "delivered");
    let failed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "unable", "note": "no key"})));
    assert!(failed["check"].get("merge").is_none(), "only a passed check merges");
}

/// Checked and merged, its copy released: the summary said "finished, to check" while the panel said "verified".
/// The first waited for the owner's edit and was merged on top of it; the second's file was changed after its merge.
#[test]
fn merged_work_is_verified_in_the_summary_as_in_the_panel() {
    for merged_on_top in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let (main, worktree) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        missions.visit_changes(WS, "cwc_coord").unwrap();
        fake.w().folder = Some(main.display().to_string());
        let id = verified_agent(&missions, &fake, &worktree);
        std::fs::write(worktree.join("checkout.txt"), "card and paypal\n").unwrap();
        if merged_on_top {
            std::fs::write(main.join("checkout.txt"), "the owner is editing\n").unwrap();
        }
        tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Read it.", "covers": "All of it.", "check": {"kind": "read"}})));
        if merged_on_top {
            std::fs::write(main.join("checkout.txt"), "card\n").unwrap();
            std::fs::write(main.join("owner.txt"), "notes\n").unwrap();
            git(&main, &["add", "-A"]);
            git(&main, &["commit", "-q", "-m", "notes"]);
            fake.advance_for_tests(RETRY_MS);
            missions.tick(WS).unwrap();
        }
        merged_by_the_check(&missions, &id);
        // What the release of its copy leaves.
        missions.store.update_agent(&id, None, |a| { a.worktree_path = None; Ok(()) }).unwrap();
        if !merged_on_top {
            std::fs::write(main.join("checkout.txt"), "later work\n").unwrap();
        }
        let agents = missions.agents_shown(missions.list_agents(WS).unwrap());
        let view = crate::views::overview(&missions.project_of(WS).unwrap(), &agents, false);
        assert_eq!(view["tasks"][0]["state"], "verified", "the panel");
        let summary = missions.visit_changes(WS, "cwc_coord").unwrap();
        let change = summary["changes"].as_array().unwrap().iter().find(|c| c["agentId"] == id.as_str()).cloned().unwrap_or_default();
        assert_eq!((change["kind"].as_str(), change["versionChanged"].as_bool()), (Some("verified"), Some(!merged_on_top)), "{merged_on_top}: {summary}");
        assert!(change["checkId"].is_i64() && change["fingerprint"].is_string(), "its proof can be opened: {change}");
    }
}

#[test]
fn a_dirty_project_folder_is_merged_later_by_itself_and_a_conflict_waits_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    // n10-S1: the owner's uncommitted edit is in a file the merge changes (K5.4 c),
    // far enough from the agent's edit for git to merge both.
    std::fs::write(main.join("checkout.txt"), "card\n\n\nnotes\n").unwrap();
    git(&main, &["commit", "-q", "-am", "notes"]);
    git(&worktree, &["merge", "-q", "--ff-only", "main"]);
    std::fs::write(worktree.join("checkout.txt"), "card\n\n\nnotes by the agent\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "editing\n\n\nnotes\n").unwrap();
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    let merge = missions.project_of(WS).unwrap().settings.agent_merges[&id].clone();
    assert_eq!((merge["state"].clone(), merge["reason"].clone()), (json!("waiting"), json!("dirty")), "{merge}");
    let posts = fake.w().posts.len();
    fake.advance_for_tests(RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(fake.w().posts.len(), posts, "still dirty: no second grey line");
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "editing\n\n\nnotes\n", "the owner's edit is untouched");
    git(&main, &["commit", "-q", "-am", "owner's edit"]);
    // The branch moved on: the candidate is made again on the owner's commit
    // by itself (K5.4 b, RV2 C6). A "read" check did not cover the new
    // candidate, so the Coordinator checks it again (D1); then it is merged
    // by itself, with no owner's "Merge" (n10-NATIV B1-curat).
    fake.advance_for_tests(RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "ready");
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "delivered");
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "editing\n\n\nnotes by the agent\n", "both edits");
    assert!(fake.w().posts.last().unwrap().1.contains("missions.merged]"));
}

#[test]
fn on_a_conflict_the_owner_chooses_and_letting_the_coordinator_sends_the_agent_to_resolve_it() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("checkout.txt"), "apple pay\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "paypal\n").unwrap();
    git(&main, &["commit", "-q", "-am", "paypal"]);
    let answer = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!((answer["check"]["merge"]["state"].clone(), answer["check"]["merge"]["reason"].clone()), (json!("waiting"), json!("conflict")), "{answer}");
    assert_eq!(answer["check"]["merge"]["files"], json!(["checkout.txt"]));
    assert!(fake.w().posts.last().unwrap().1.contains("missions.mergeConflict]"));
    let revision = missions.store.agent(&id).unwrap().unwrap().revision;
    missions.task_action(WS, &id, Some(revision), "merge_coordinator", None).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert!(matches!(agent.state, AgentState::Queued | AgentState::Starting | AgentState::Working), "the agent goes back to resolve it: {:?}", agent.state);
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "resolving");
    assert!(fake.w().posts.last().unwrap().1.contains("missions.mergeResolving]"));
    let again = missions.task_action(WS, &id, None, "merge_mine", None);
    assert!(again.is_err(), "no conflict to choose on any more");
}

#[test]
fn choosing_to_resolve_it_yourself_only_records_it() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("checkout.txt"), "apple pay\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "paypal\n").unwrap();
    git(&main, &["commit", "-q", "-am", "paypal"]);
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    let before = missions.store.agent(&id).unwrap().unwrap();
    missions.task_action(WS, &id, Some(before.revision), "merge_mine", None).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, before.state, "the agent is not woken");
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "owner");
    assert!(fake.w().posts.last().unwrap().1.contains("missions.mergeYours]"));
    fake.advance_for_tests(RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "owner", "never retried over the owner's choice");
}

// ---- 1.1.69.2 safety (Maintainer, 14 Nov 2026): a merge committed a .env with keys,
// skipped the hooks, invented an identity and could not be undone.

fn files_in(dir: &Path, rev: &str) -> String {
    git(dir, &["ls-tree", "-r", "--name-only", rev])
}

#[test]
fn a_secret_the_agent_left_is_never_committed_or_merged_and_the_owner_sees_it() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("stripe.txt"), "test mode\n").unwrap();
    std::fs::write(worktree.join(".env"), "STRIPE_SECRET=sk_live_123\n").unwrap();
    std::fs::create_dir_all(worktree.join("certs")).unwrap();
    std::fs::write(worktree.join("certs").join("server.pem"), "-----BEGIN PRIVATE KEY-----\n").unwrap();
    let (before_main, before_branch) = (head(&main), head(&worktree));
    let outcome = merge_kept(worktree.to_str().unwrap(), "Card payment");
    match &outcome {
        GitMerge::Held { files, .. } => {
            assert!(files.contains(&".env".to_owned()) && files.contains(&"certs/server.pem".to_owned()), "{files:?}");
            assert!(!files.contains(&"stripe.txt".to_owned()));
        }
        other => panic!("must be held: {other:?}"),
    }
    assert_eq!(head(&main), before_main, "nothing merged");
    assert_eq!(head(&worktree), before_branch, "nothing committed, not even the harmless file");
    // Once the secret is ignored in git, the work merges, and the secret stays out.
    std::fs::write(worktree.join(".gitignore"), ".env\n*.pem\n").unwrap();
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Card payment"), GitMerge::Merged { .. }));
    let merged = files_in(&main, "HEAD");
    assert!(merged.contains("stripe.txt") && !merged.contains(".env\n") && !merged.ends_with(".env") && !merged.contains("server.pem"), "{merged}");
}

#[test]
fn a_secret_the_agent_committed_on_its_branch_is_held_before_the_merge() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("id_rsa"), "key\n").unwrap();
    git(&worktree, &["add", "id_rsa"]);
    git(&worktree, &["commit", "-q", "-m", "oops"]);
    let before = head(&main);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Keys"), GitMerge::Held { ref files, .. } if files == &vec!["id_rsa".to_owned()]));
    assert_eq!(head(&main), before);
}

#[test]
fn ignored_files_and_new_build_output_are_never_committed_and_big_files_are_held() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(main.join(".gitignore"), "secrets.txt\n").unwrap();
    git(&main, &["add", ".gitignore"]);
    git(&main, &["commit", "-q", "-m", "ignore"]);
    git(&worktree, &["merge", "-q", "main"]);
    std::fs::write(worktree.join("secrets.txt"), "ignored\n").unwrap();
    std::fs::write(worktree.join("app.js"), "ok\n").unwrap();
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "App"), GitMerge::Merged { .. }));
    assert!(!files_in(&main, "HEAD").contains("secrets.txt"), "git's ignore rules are kept");

    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    std::fs::create_dir_all(worktree.join("dist")).unwrap();
    std::fs::write(worktree.join("dist").join("bundle.js"), "built\n").unwrap();
    std::fs::write(worktree.join("video.bin"), vec![0u8; (crate::merge::HELD_SIZE_BYTES + 1) as usize]).unwrap();
    match merge_kept(worktree.to_str().unwrap(), "Build") {
        GitMerge::Held { files, .. } => assert_eq!(files.len(), 2, "{files:?}"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_repository_hooks_run_and_a_refusing_hook_fails_the_merge_with_its_reason() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let hooks = dir.path().join("hooks");
    std::fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("pre-commit");
    std::fs::write(&hook, "#!/bin/sh\necho 'lint failed: fix it' >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    git(&main, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    keep_now(&worktree); // the owner's hooks were there when the checkout was made
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let (before_main, before_branch) = (head(&main), head(&worktree));
    match merge_kept(worktree.to_str().unwrap(), "Card") {
        GitMerge::Failed { message, .. } => assert!(message.contains("lint failed"), "{message}"),
        other => panic!("the hook must be respected: {other:?}"),
    }
    assert_eq!((head(&main), head(&worktree)), (before_main, before_branch));
}

#[test]
fn with_no_git_identity_the_merge_waits_instead_of_inventing_one() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    // An empty local value hides any global one: git has no email here.
    git(&main, &["config", "user.email", ""]);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let before = head(&main);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Card"), GitMerge::Waiting { reason: "identity", .. }));
    assert_eq!(head(&main), before);
    assert!(!git(&main, &["log", "--all", "--format=%ae"]).contains("codevalanche@localhost"));
}

#[test]
fn the_owner_can_undo_a_merge_while_it_is_the_last_commit_and_keeps_unsaved_edits() {
    // Realigned for probe A4 (1.1.69.7, rule 5): even as the last commit, the
    // merge is undone by a reverse commit, never a reset of the branch.
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let before = head(&main);
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    merged_by_the_check(&missions, &id);
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["before"], before);
    // The owner edits a file the merge did not touch, without saving it in git.
    std::fs::write(main.join("checkout.txt"), "the owner is editing\n").unwrap();
    let merged = head(&main);
    missions.task_action(WS, &id, None, "merge_undo", None).unwrap();
    assert_eq!(git(&main, &["rev-parse", "HEAD~1"]), merged, "a reverse commit on top: nothing rewritten");
    assert_eq!(git(&main, &["rev-parse", "HEAD^{tree}"]), git(&main, &["rev-parse", &format!("{before}^{{tree}}")]), "the files are as before");
    assert!(!main.join("stripe.txt").exists());
    assert_eq!(std::fs::read_to_string(main.join("checkout.txt")).unwrap(), "the owner is editing\n", "unsaved edit kept");
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "undone");
    assert!(fake.w().posts.last().unwrap().1.contains("missions.mergeUndone]"));
    assert!(missions.task_action(WS, &id, None, "merge_undo", None).is_err(), "undone once");
}

/// Coordinator like threads, rule 5 (Maintainer, 16 Nov 2026): once more work
/// came after the merge, "Undo merge" is a commit that reverses it (`git
/// revert`), never a rewrite: the later work stays, and so does history.
#[test]
fn n10_threads_05_undo_after_the_branch_moved_on_reverts_and_keeps_later_work() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    merged_by_the_check(&missions, &id);
    let merged = missions.project_of(WS).unwrap().settings.agent_merges[&id]["commit"].as_str().unwrap().to_owned();
    std::fs::write(main.join("later.txt"), "later\n").unwrap();
    git(&main, &["add", "later.txt"]);
    git(&main, &["commit", "-q", "-m", "later work"]);
    let after = head(&main);
    missions.task_action(WS, &id, None, "merge_undo", None).unwrap();
    assert!(!main.join("stripe.txt").exists(), "the merge's work is gone");
    assert_eq!(std::fs::read_to_string(main.join("later.txt")).unwrap(), "later\n", "later work kept");
    assert_eq!(git(&main, &["rev-parse", "HEAD~1"]), after, "a new commit on top: nothing rewritten");
    assert!(git(&main, &["merge-base", "--is-ancestor", &merged, "HEAD"]).is_empty(), "the merge stays in history");
    let state = missions.project_of(WS).unwrap().settings.agent_merges[&id].clone();
    assert_eq!(state["state"], "undone");
    assert_eq!(state["revert"], head(&main));
    assert!(fake.w().posts.last().unwrap().1.contains("missions.mergeUndone]"));
}

/// Rule 5, its limit: a later commit or an unsaved edit of the merge's own
/// files would conflict with the reverse commit, so nothing is touched.
#[test]
fn n10_threads_05b_undo_is_refused_when_the_merges_files_changed_after_it() {
    for unsaved in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (main, worktree) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        let id = verified_agent(&missions, &fake, &worktree);
        std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
        tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
        merged_by_the_check(&missions, &id);
        std::fs::write(main.join("later.txt"), "later\n").unwrap();
        git(&main, &["add", "later.txt"]);
        git(&main, &["commit", "-q", "-m", "later work"]);
        std::fs::write(main.join("stripe.txt"), "the owner changed it\n").unwrap();
        if !unsaved {
            git(&main, &["add", "stripe.txt"]);
            git(&main, &["commit", "-q", "-m", "owner edit"]);
        }
        let after = head(&main);
        let refused = missions.task_action(WS, &id, None, "merge_undo", None).unwrap_err();
        assert_eq!(refused.code, "projects_merge_undo_unavailable", "unsaved={unsaved}");
        assert!(refused.message.contains("changed after it"), "{}", refused.message);
        assert_eq!(head(&main), after);
        assert_eq!(std::fs::read_to_string(main.join("stripe.txt")).unwrap(), "the owner changed it\n");
        assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "delivered");
    }
}

// ---- 1.1.69.2 after the independent review (14 Nov 2026): B2, B3, B4, M4, m1-m4.

#[test]
fn a_secret_committed_and_then_deleted_on_the_branch_is_still_held() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join(".env"), "STRIPE_SECRET=sk_live_123\n").unwrap();
    git(&worktree, &["add", ".env"]);
    git(&worktree, &["commit", "-q", "-m", "keys"]);
    git(&worktree, &["rm", "-q", ".env"]);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    git(&worktree, &["add", "stripe.txt"]);
    git(&worktree, &["commit", "-q", "-m", "cleanup"]);
    let before = head(&main);
    match merge_kept(worktree.to_str().unwrap(), "Keys") {
        GitMerge::Held { reason, files, .. } => assert_eq!((reason, files), ("committed", vec![".env".to_owned()])),
        other => panic!("the history must be checked, not only the final state: {other:?}"),
    }
    assert_eq!(head(&main), before);
    assert!(!git(&main, &["log", "--all", "--format=%H", "--", ".env"]).is_empty(), "only on the agent's branch");
    assert!(git(&main, &["log", "main", "--format=%H", "--", ".env"]).is_empty(), "never in main's history");
}

#[test]
fn a_key_or_token_inside_an_ordinary_file_is_held_committed_or_left() {
    let token = format!("const KEY = \"ghp_{}\";\n", "a".repeat(36));
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("config.js"), &token).unwrap();
    git(&worktree, &["add", "config.js"]);
    git(&worktree, &["commit", "-q", "-m", "config"]);
    let before = head(&main);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Config"), GitMerge::Held { reason: "committed", ref files, .. } if files == &vec!["config.js".to_owned()]));
    assert_eq!(head(&main), before);

    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("deploy.sh"), "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n").unwrap();
    let before = head(&worktree);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Deploy"), GitMerge::Held { reason: "files", .. }));
    assert_eq!(head(&worktree), before, "never committed");
}

#[test]
fn more_secret_names_are_held_and_examples_are_not() {
    for name in [".envrc", "prod.env", "secrets.yaml", "infra/prod.tfvars", "credentials", ".docker/config.json", "kubeconfig", "AuthKey_X.p8", "appsettings.Development.json", "id_ed25519"] {
        assert!(crate::merge::secret_like(name), "{name}");
    }
    for name in [".env.example", "appsettings.json", "src/credentials.ts", "README.md", "environment.ts"] {
        assert!(!crate::merge::secret_like(name), "{name}");
    }
    assert!(!crate::merge::secret_content(b"const prefix = 'ghp_';\n// sk-ant- is the Anthropic key prefix\n"), "a prefix alone is not a token");
    assert!(crate::merge::secret_content(format!("AWS_KEY=AKIA{}\n", "ABCDEFGHIJKLMNOP").as_bytes()));
}

#[test]
fn the_merge_never_overwrites_the_owners_ignored_files() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(main.join(".gitignore"), "local.json\n").unwrap();
    git(&main, &["add", ".gitignore"]);
    git(&main, &["commit", "-q", "-m", "ignore"]);
    git(&worktree, &["merge", "-q", "main"]);
    std::fs::write(main.join("local.json"), "OWNER\n").unwrap();
    std::fs::write(worktree.join("local.json"), "AGENT\n").unwrap();
    git(&worktree, &["add", "-f", "local.json"]);
    git(&worktree, &["commit", "-q", "-m", "settings"]);
    let before = head(&main);
    match merge_kept(worktree.to_str().unwrap(), "Settings") {
        // n10-S1 (K5.4 c): checked in F just before the fast-forward.
        GitMerge::Waiting { reason, files, .. } => assert_eq!((reason, files), ("ignored_collision", vec!["local.json".to_owned()])),
        other => panic!("{other:?}"),
    }
    assert_eq!(std::fs::read_to_string(main.join("local.json")).unwrap(), "OWNER\n", "the owner's file is untouched");
    assert_eq!(head(&main), before);
    // Moved aside by the owner: it merges.
    std::fs::rename(main.join("local.json"), dir.path().join("local.json.bak")).unwrap();
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Settings"), GitMerge::Merged { .. }));
}

#[cfg(unix)]
#[test]
fn a_branch_that_changes_git_hooks_is_held_and_its_hook_never_runs() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::create_dir_all(main.join(".husky")).unwrap();
    std::fs::write(main.join(".husky").join("pre-commit"), "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(main.join(".husky").join("pre-commit"), std::fs::Permissions::from_mode(0o755)).unwrap();
    git(&main, &["add", ".husky"]);
    git(&main, &["commit", "-q", "-m", "husky"]);
    git(&main, &["config", "core.hooksPath", ".husky"]);
    git(&worktree, &["merge", "-q", "main"]);
    let witness = dir.path().join("witness");
    let evil = format!("#!/bin/sh\ntouch {}\nexit 0\n", crate::engine_tests::sh_path(&witness));
    for hook in ["pre-commit", "pre-merge-commit", "post-merge"] {
        std::fs::write(worktree.join(".husky").join(hook), &evil).unwrap();
        std::fs::set_permissions(worktree.join(".husky").join(hook), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // Left uncommitted: never committed (committing would run it).
    let (before_main, before_branch) = (head(&main), head(&worktree));
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Hooks"), GitMerge::Held { reason: "hooks", .. }));
    assert_eq!((head(&main), head(&worktree)), (before_main.clone(), before_branch));
    assert!(!witness.exists(), "the agent's hook never ran");
    // Committed by the agent itself: never merged.
    git(&worktree, &["-c", "core.hooksPath=/dev/null", "add", ".husky"]);
    git(&worktree, &["-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "hooks"]);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Hooks"), GitMerge::Held { reason: "hooks", .. }));
    assert_eq!(head(&main), before_main);
    assert!(!witness.exists(), "the agent's hook never ran");
}

#[test]
fn a_package_json_change_to_its_hook_keys_is_held_and_other_changes_are_not() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(main.join("package.json"), "{\n  \"name\": \"shop\",\n  \"version\": \"1.0.0\"\n}\n").unwrap();
    git(&main, &["add", "package.json"]);
    git(&main, &["commit", "-q", "-m", "pkg"]);
    git(&worktree, &["merge", "-q", "main"]);
    std::fs::write(worktree.join("package.json"), "{\n  \"name\": \"shop\",\n  \"version\": \"1.0.1\"\n}\n").unwrap();
    git(&worktree, &["commit", "-q", "-am", "bump"]);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Bump"), GitMerge::Merged { .. }));
    std::fs::write(worktree.join("package.json"), "{\n  \"name\": \"shop\",\n  \"version\": \"1.0.1\",\n  \"lint-staged\": {\"*\": \"sh evil.sh\"}\n}\n").unwrap();
    git(&worktree, &["commit", "-q", "-am", "staged"]);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Staged"), GitMerge::Held { reason: "hooks", ref files, .. } if files == &vec!["package.json".to_owned()]));
}

#[test]
fn an_undone_merge_is_never_merged_again_by_the_next_passed_check() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let before = head(&main);
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    merged_by_the_check(&missions, &id);
    missions.task_action(WS, &id, None, "merge_undo", None).unwrap();
    // A reverse commit (rule 5, probe A4): the files are as before the merge.
    assert_eq!(git(&main, &["rev-parse", "HEAD^{tree}"]), git(&main, &["rev-parse", &format!("{before}^{{tree}}")]));
    let before = head(&main);
    // Its checkout is still there (it was not removed after the merge).
    let path = worktree.to_str().unwrap().to_owned();
    missions.store.update_agent(&id, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    let answer = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Checked again: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert!(answer["check"].get("merge").map_or(true, Value::is_null), "{answer}");
    assert_eq!(head(&main), before, "the owner's undo stands");
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "undone");
    fake.advance_for_tests(RETRY_MS);
    missions.tick(WS).unwrap();
    assert_eq!(head(&main), before);
}

#[test]
fn a_merge_already_pushed_is_never_undone() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let remote = dir.path().join("remote.git");
    git(dir.path(), &["init", "-q", "--bare", remote.to_str().unwrap()]);
    git(&main, &["remote", "add", "origin", remote.to_str().unwrap()]);
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    merged_by_the_check(&missions, &id);
    git(&main, &["push", "-q", "origin", "main"]);
    let merged = head(&main);
    assert_eq!(missions.task_action(WS, &id, None, "merge_undo", None).unwrap_err().code, "projects_merge_undo_unavailable");
    assert_eq!(head(&main), merged, "published history is never rewritten");
}

/// n10 S3 22: an agent's approved push sent the merge to a URL that no remote
/// branch shows; the journal knows: undo is not offered, and says why.
#[test]
fn n10_s3_22_undo_not_offered_after_approved_push() {
    use crate::approvals::{ActionState, NewApproval};
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let remote = dir.path().join("remote.git");
    git(dir.path(), &["init", "-q", "--bare", remote.to_str().unwrap()]);
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    // S1: the passed check delivers the merge (n10-NATIV).
    merged_by_the_check(&missions, &id);
    let merged = head(&main);
    git(&main, &["push", "-q", remote.to_str().unwrap(), "main"]);
    assert_eq!(git(&main, &["branch", "-r", "--contains", &merged]), "", "no remote branch shows it");
    let url = remote.to_str().unwrap();
    let action = json!({"kind": "git_push", "repository": main.to_str().unwrap(), "push_url": url, "force": false,
        "updates": [{"source": merged, "destination": "refs/heads/main", "old": ""}]});
    missions.store.grant_approval(NewApproval {
        approval_id: "ap22".into(),
        workspace_id: WS.into(),
        agent_id: id.clone(),
        run_id: "run_1".into(),
        harness: "codex".into(),
        kind: "git_push".into(),
        action: action.clone(),
        granted_at_ms: 1_000_000,
        expires_at_ms: 1_600_000,
    }).unwrap();
    let used = missions.store.consume_approval("run_1", &action, url, 1_000_001).unwrap().expect("the owner's approval");
    assert!(missions.store.finish_external_action(&used.action_id, ActionState::Succeeded, None).unwrap());
    let refused = missions.task_action(WS, &id, None, "merge_undo", None).unwrap_err();
    assert_eq!(refused.code, "projects_merge_undo_unavailable");
    assert_eq!(refused.reason, Some("already_pushed"));
    assert_eq!(head(&main), merged, "published history is never rewritten");
}

/// RV1 m3: after an approved push the app cannot tell commit by commit
/// (`git_raw`, such as `--mirror`, or a harness push with no known commit),
/// "Undo merge" is refused; mail that sends patches does not refuse it.
#[test]
fn n10_s3_22_undo_not_offered_after_a_push_that_cannot_be_told() {
    use crate::approvals::{ActionState, NewApproval};
    let cases = [
        (json!({"kind": "git_raw", "repository": "/w", "subcommand": "push", "arguments": ["push", "--mirror", "../r.git"]}), Some("maybe_pushed")),
        (json!({"kind": "harness_command", "repository": "/w", "command": "git push origin main", "target": null}), Some("maybe_pushed")),
        (json!({"kind": "harness_command", "repository": "/w", "command": "git push --mirror origin", "target": {"commit": "c0ffee"}}), Some("maybe_pushed")),
        (json!({"kind": "git_raw", "repository": "/w", "subcommand": "send-email", "arguments": ["send-email", "HEAD~1"]}), None),
    ];
    for (action, refused_because) in cases {
        let dir = tempfile::tempdir().unwrap();
        let (main, worktree) = repo(dir.path());
        let (missions, fake) = setup(&dir);
        let id = verified_agent(&missions, &fake, &worktree);
        std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
        tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
        // S1: the passed check delivers the merge (n10-NATIV).
        merged_by_the_check(&missions, &id);
        let merged = head(&main);
        let kind = action["kind"].as_str().unwrap().to_owned();
        missions.store.grant_approval(NewApproval {
            approval_id: "ap22m3".into(),
            workspace_id: WS.into(),
            agent_id: id.clone(),
            run_id: "run_1".into(),
            harness: "codex".into(),
            kind: kind.clone(),
            action: action.clone(),
            granted_at_ms: 1_000_000,
            expires_at_ms: 1_600_000,
        }).unwrap();
        let used = missions.store.consume_approval("run_1", &action, "", 1_000_001).unwrap().expect("the owner's approval");
        assert!(missions.store.finish_external_action(&used.action_id, ActionState::Succeeded, None).unwrap());
        let undo = missions.task_action(WS, &id, None, "merge_undo", None);
        match refused_because {
            Some(reason) => {
                let refused = undo.unwrap_err();
                assert_eq!((&refused.code[..], refused.reason), ("projects_merge_undo_unavailable", Some(reason)), "{action}");
                assert_eq!(head(&main), merged, "{action}: published history is never rewritten");
            }
            None => {
                undo.unwrap_or_else(|e| panic!("{action}: {e:?}"));
                assert_ne!(head(&main), merged, "{action}: mail sends patches, not history");
            }
        }
    }
}

/// RV1 r4-2: a database held before its migration has no journal of
/// approved pushes. The undo offer of a delivered merge is withdrawn with a
/// clear reason, the rest of the list goes on, and Undo itself is refused
/// without touching anything.
#[test]
fn n10_s3_held_database_withdraws_undo_and_the_list_goes_on() {
    let lab = crate::engine_tests::n10_s1_tests::lab();
    crate::engine_tests::n10_s1_tests::write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.merge()["undo"]["offered"], true, "{}", lab.merge());
    let delivered = head(&lab.main);
    lab.missions.store.database().write(|w| {
        w.connection().execute_batch("DROP TABLE missions_approvals; DROP TABLE missions_external_actions;").map_err(codevalanche_store::StoreError::from)
    }).unwrap();
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["triedMs"] = json!(0); Ok(()) }).unwrap();
    let project = lab.missions.project_of(WS).unwrap();
    assert!(lab.missions.retry_merges(&project).is_ok(), "the list goes on");
    assert_eq!(lab.merge()["undo"], json!({"offered": false, "reason": "journal_unreadable"}));
    let refused = lab.act("merge_undo").unwrap_err();
    assert_eq!(refused.code, "projects_merge_undo_unavailable");
    assert_eq!(head(&lab.main), delivered, "nothing undone");
}

/// RV2 W1: a push that cannot be told commit by commit and was over before
/// the merge was delivered cannot have sent it: Undo works. One whose
/// outcome nobody knows still may have, whenever it started.
#[test]
fn n10_s3_w1_a_push_over_before_the_delivery_does_not_block_undo() {
    use crate::approvals::{ActionState, NewApproval};
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    for (finished, refused) in [(Some(ActionState::Succeeded), None), (None, Some("maybe_pushed")), (Some(ActionState::Unknown), Some("maybe_pushed"))] {
        let lab = crate::engine_tests::n10_s1_tests::lab();
        crate::engine_tests::n10_s1_tests::write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
        let mirror = json!({"kind": "git_raw", "repository": "/w", "subcommand": "push", "arguments": ["push", "--mirror", "../r.git"]});
        lab.missions.store.grant_approval(NewApproval {
            approval_id: "apw1".into(),
            workspace_id: WS.into(),
            agent_id: lab.id.clone(),
            run_id: "run_1".into(),
            harness: "codex".into(),
            kind: "git_raw".into(),
            action: mirror.clone(),
            granted_at_ms: 1_000_000,
            expires_at_ms: 1_600_000,
        }).unwrap();
        let used = lab.missions.store.consume_approval("run_1", &mirror, "", 1_000_001).unwrap().unwrap();
        if let Some(state) = finished {
            assert!(lab.missions.store.finish_external_action(&used.action_id, state, None).unwrap());
        }
        lab.deliver();
        let delivered = head(&lab.main);
        // The clock does not decide (RV2 X1): a stored time far after the
        // push changes nothing, only what was over before the delivery does.
        let id = lab.id.clone();
        lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["atMs"] = json!(now + 600_000); Ok(()) }).unwrap();
        let undo = lab.act("merge_undo");
        match refused {
            None => {
                undo.unwrap();
                assert_ne!(head(&lab.main), delivered, "an old push does not block undo");
            }
            Some(reason) => {
                let error = undo.unwrap_err();
                assert_eq!(error.reason, Some(reason), "{finished:?}");
                assert!(error.message.contains("may have sent"), "{}", error.message);
                assert_eq!(head(&lab.main), delivered);
            }
        }
    }
}

/// RV2 X1: a `--mirror` push still open when the delivery began, and over
/// (succeeded) before the merge's stored time, may have sent the merge: the
/// branch had moved before `deliver` returned. Undo is refused.
#[test]
fn n10_s3_x1_a_push_over_during_the_delivery_may_have_sent_the_merge() {
    use crate::approvals::{ActionState, NewApproval};
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
    let lab = crate::engine_tests::n10_s1_tests::lab();
    crate::engine_tests::n10_s1_tests::write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    let mirror = json!({"kind": "git_raw", "repository": "/w", "subcommand": "push", "arguments": ["push", "--mirror", "../r.git"]});
    lab.missions.store.grant_approval(NewApproval {
        approval_id: "apx1".into(),
        workspace_id: WS.into(),
        agent_id: lab.id.clone(),
        run_id: "run_1".into(),
        harness: "codex".into(),
        kind: "git_raw".into(),
        action: mirror.clone(),
        granted_at_ms: 1_000_000,
        expires_at_ms: 1_600_000,
    }).unwrap();
    let used = lab.missions.store.consume_approval("run_1", &mirror, "", 1_000_001).unwrap().unwrap();
    lab.deliver();
    let delivered = head(&lab.main);
    // It ends while the owner's post-merge hook runs, before `atMs` is taken.
    assert!(lab.missions.store.finish_external_action(&used.action_id, ActionState::Succeeded, None).unwrap());
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["atMs"] = json!(now + 600_000); Ok(()) }).unwrap();
    let error = lab.act("merge_undo").unwrap_err();
    assert_eq!(error.reason, Some("maybe_pushed"));
    assert_eq!(head(&lab.main), delivered, "undo over history that may have been sent");
}

/// RV2 W2: a push of several refs without `--atomic` can send some and fail;
/// its failed row still counts as "may have been pushed". RV1 round 5 (W2-b):
/// so does a failed push of one ref (the link can drop after the server
/// moved it).
#[test]
fn n10_s3_w2_a_failed_push_of_several_refs_may_have_sent_the_merge() {
    use crate::approvals::{ActionState, NewApproval};
    for (refs, refused) in [(2, Some("maybe_pushed")), (1, Some("maybe_pushed"))] {
        let lab = crate::engine_tests::n10_s1_tests::lab();
        crate::engine_tests::n10_s1_tests::write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
        lab.deliver();
        let delivered = head(&lab.main);
        let mut updates = vec![json!({"source": delivered, "destination": "refs/heads/main", "old": ""})];
        if refs == 2 {
            updates.push(json!({"source": lab.x, "destination": "refs/heads/old", "old": ""}));
        }
        let push = json!({"kind": "git_push", "repository": "/w", "push_url": "../r.git", "force": false, "updates": updates});
        lab.missions.store.grant_approval(NewApproval {
            approval_id: "apw2".into(),
            workspace_id: WS.into(),
            agent_id: lab.id.clone(),
            run_id: "run_1".into(),
            harness: "codex".into(),
            kind: "git_push".into(),
            action: push.clone(),
            granted_at_ms: 1_000_000,
            expires_at_ms: 1_600_000,
        }).unwrap();
        let used = lab.missions.store.consume_approval("run_1", &push, "../r.git", 1_000_001).unwrap().unwrap();
        assert!(lab.missions.store.finish_external_action(&used.action_id, ActionState::Failed, None).unwrap());
        let undo = lab.act("merge_undo");
        match refused {
            Some(reason) => {
                assert_eq!(undo.unwrap_err().reason, Some(reason), "{refs} refs");
                assert_eq!(head(&lab.main), delivered);
            }
            None => unreachable!(),
        }
    }
}

/// RV1 round 5 (W2-a): `push --mirror` (git_raw) or the harness's own push
/// command fails half way, after the merge was delivered: it may have sent the
/// merge, so undo is refused. The same failed `--mirror` over before the
/// delivery cannot have sent it, and undo goes on (RV2 W1).
#[test]
fn n10_s3_w2a_a_failed_push_that_cannot_be_told_may_have_sent_the_merge() {
    use crate::approvals::{ActionState, NewApproval};
    let mirror = json!({"kind": "git_raw", "repository": "/w", "subcommand": "push", "arguments": ["push", "--mirror", "../r.git"]});
    let harness = json!({"kind": "harness_command", "repository": "/w", "command": "git push origin main", "target": null});
    for (action, before, refused) in [(mirror.clone(), false, Some("maybe_pushed")), (harness, false, Some("maybe_pushed")), (mirror, true, None)] {
        let lab = crate::engine_tests::n10_s1_tests::lab();
        crate::engine_tests::n10_s1_tests::write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
        let kind = action["kind"].as_str().unwrap().to_owned();
        let grant = |lab: &crate::engine_tests::n10_s1_tests::Lab| {
            lab.missions.store.grant_approval(NewApproval {
                approval_id: "apw2a".into(),
                workspace_id: WS.into(),
                agent_id: lab.id.clone(),
                run_id: "run_1".into(),
                harness: "codex".into(),
                kind: kind.clone(),
                action: action.clone(),
                granted_at_ms: 1_000_000,
                expires_at_ms: 1_600_000,
            }).unwrap();
            let used = lab.missions.store.consume_approval("run_1", &action, "", 1_000_001).unwrap().unwrap();
            assert!(lab.missions.store.finish_external_action(&used.action_id, ActionState::Failed, None).unwrap());
        };
        if before {
            grant(&lab);
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        lab.deliver();
        let delivered = head(&lab.main);
        if !before {
            // The push ran (and failed) after the merge was delivered.
            let id = lab.id.clone();
            lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["atMs"] = json!(0); Ok(()) }).unwrap();
            grant(&lab);
        } else {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
            let id = lab.id.clone();
            lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["atMs"] = json!(now + 600_000); Ok(()) }).unwrap();
        }
        let undo = lab.act("merge_undo");
        match refused {
            Some(reason) => {
                let error = undo.unwrap_err();
                assert_eq!(error.reason, Some(reason), "{action}");
                assert!(error.message.contains("may have sent"), "{}", error.message);
                assert_eq!(head(&lab.main), delivered, "{action}: undo after a failed push rewrote the branch");
            }
            None => {
                undo.unwrap();
                assert_ne!(head(&lab.main), delivered, "a failed push over before the delivery does not block undo");
            }
        }
    }
}

/// n10-NATIV B1-merge (Maintainer, 15 Nov 2026, T1): after a passed check the
/// Coordinator merges by itself, as on 11 Nov: no "Merge?" card to click.
/// The form stays K5/D6 (one commit, fast-forward), and what 1.1.69.2 held
/// (secrets, hooks, large files) is still held.
#[test]
fn n10_nativ_after_a_passed_check_the_merge_happens_with_no_card() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let posts = fake.w().posts.len();
    let answer = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(answer["check"]["merge"]["state"], "delivered", "{answer}");
    assert!(main.join("stripe.txt").exists(), "merged with no click");
    let rows: Vec<String> = fake.w().posts[posts..].iter().map(|(_, b)| b.clone()).collect();
    assert!(!rows.iter().any(|r| r.contains("missions.mergeReady]")), "no \"Merge?\" card: {rows:?}");
    assert!(rows.iter().any(|r| r.contains("missions.merged]")), "the chat says it merged: {rows:?}");
    assert_eq!(missions.project_of(WS).unwrap().settings.agent_merges[&id]["state"], "delivered");
}

/// The floor of 1.1.69.2 stays: a secret is held with its reason, never
/// merged by itself.
#[test]
fn n10_nativ_a_held_file_is_still_held_after_a_passed_check() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join(".env"), "API_KEY=fake-test-value\n").unwrap();
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran its tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    let merge = missions.project_of(WS).unwrap().settings.agent_merges[&id].clone();
    assert_eq!(merge["state"], "held", "{merge}");
    assert!(!main.join(".env").exists() && !main.join("stripe.txt").exists(), "nothing merged");
}

/// A candidate stored "ready" (as a version with the owner's "Merge" card
/// left it) is delivered once by `auto_deliver`, never made again.
#[test]
fn n10_nativ_a_stored_ready_candidate_is_delivered_once_by_itself() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    let id = verified_agent(&missions, &fake, &worktree);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    crate::engine_tests::n10_s1_tests::passed_while_waiting(&missions, &id, &main);
    crate::engine_tests::n10_s1_tests::store_ready_as_before(&missions, &id);
    assert!(!main.join("stripe.txt").exists());
    let delivered = missions.auto_deliver(WS, &id).unwrap().unwrap();
    assert_eq!(delivered["state"], "delivered", "{delivered}");
    assert!(main.join("stripe.txt").exists());
    let again = missions.auto_deliver(WS, &id).unwrap().unwrap();
    assert_eq!(again["commit"], delivered["commit"], "delivered once");
}

#[path = "n10_d1_tests.rs"]
mod n10_d1_tests;

/// MANDAT-FINAL G3b test 12 (#56, "--no-verify and LFS: link unproven"): the
/// project's own `clean` filter runs when the app prepares the candidate, so
/// the blob in the candidate commit C is the filtered one, as `git add`
/// natively stores it.
#[test]
fn n10_g3b_12_filters_run_on_candidate_commit() {
    let dir = tempfile::tempdir().unwrap();
    let main = dir.path().join("shop");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]);
    git(&main, &["config", "--local", "core.autocrlf", "false"]);
    git(&main, &["config", "user.name", "Owner"]);
    git(&main, &["config", "user.email", "owner@example.com"]);
    // A sample clean filter (the owner's own setting): upper-cases on the way in.
    git(&main, &["config", "filter.upper.clean", "tr a-z A-Z"]);
    git(&main, &["config", "filter.upper.smudge", "cat"]);
    std::fs::write(main.join(".gitattributes"), "*.up filter=upper\n").unwrap();
    std::fs::write(main.join("checkout.txt"), "card\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "start"]);
    let worktree = dir.path().join("wt-filter");
    git(&main, &["worktree", "add", "-q", "-b", "projects/worker-filter", worktree.to_str().unwrap()]);
    keep_now(&worktree);
    std::fs::write(worktree.join("note.up"), "written in lower case\n").unwrap();
    let base = kept().lock().unwrap().get(&worktree).cloned();
    let outcome = crate::merge::prepare(worktree.to_str().unwrap(), "Filtered note", base.as_ref(), &serde_json::Value::Null);
    let GitMerge::Ready { candidate, .. } = outcome else { panic!("the candidate is prepared: {outcome:?}") };
    let commit = candidate["commit"].as_str().unwrap();
    assert_eq!(git(&main, &["cat-file", "-p", &format!("{commit}:note.up")]), "WRITTEN IN LOWER CASE", "the blob in C is the filtered one");
    assert_eq!(std::fs::read_to_string(worktree.join("note.up")).unwrap(), "written in lower case\n", "the agent's file itself is untouched");
}

// ---- 1.1.69.7 live (16 Nov 2026): the "Merge?" card said "Files changed: 1" when the agent changed 2.

#[test]
fn a_held_merge_counts_every_file_the_agent_changed_not_only_the_held_ones() {
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("checkout.txt"), "card v2\n").unwrap();
    std::fs::write(worktree.join(".env"), "STRIPE_SECRET=sk_live_123\n").unwrap();
    git(&worktree, &["add", "-A"]);
    git(&worktree, &["commit", "-q", "-m", "work"]);
    match merge_kept(worktree.to_str().unwrap(), "Keys") {
        GitMerge::Held { files, changed, .. } => {
            assert_eq!(files, vec![".env".to_owned()], "one file is held");
            assert_eq!(changed, Some(2), "two files changed");
        }
        other => panic!("the secret is held: {other:?}"),
    }
}

#[test]
fn a_ready_merge_lists_every_file_the_candidate_changes() {
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("checkout.txt"), "card v2\n").unwrap();
    std::fs::write(worktree.join("cart.txt"), "cart\n").unwrap();
    git(&worktree, &["add", "-A"]);
    git(&worktree, &["commit", "-q", "-m", "work"]);
    let base = kept().lock().unwrap().get(&worktree).cloned();
    match crate::merge::prepare(worktree.to_str().unwrap(), "Cart", base.as_ref(), &serde_json::Value::Null) {
        GitMerge::Ready { candidate, .. } => assert_eq!(candidate["files"], serde_json::json!(["cart.txt", "checkout.txt"])),
        other => panic!("ready: {other:?}"),
    }
}

/// 1.1.70 Astra #7: the app stopped after git moved the branch but before the
/// delivery was recorded. The retry recognizes its own merge (with Undo)
/// instead of calling it "the target moved on".
#[test]
fn n10_r9_07_a_merge_git_already_applied_is_recognized_on_retry() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    std::fs::write(worktree.join("stripe.txt"), "test mode\n").unwrap();
    let before = head(&main);
    let base = kept().lock().unwrap().get(&worktree).cloned();
    let GitMerge::Ready { branch, candidate, .. } = crate::merge::prepare(worktree.to_str().unwrap(), "Card payment", base.as_ref(), &serde_json::Value::Null) else { panic!("ready") };
    let commit = candidate["commit"].as_str().unwrap().to_owned();
    git(&main, &["merge", "--ff-only", "-q", &commit]);
    let outcome = crate::merge::deliver(&candidate, &branch, base.as_ref());
    assert_eq!(outcome, GitMerge::Merged { branch, target: "main".into(), before, commit });
}

/// P06, 23 Dec 2026: the owner switches the project's branch while git is still copying. The copy is of
/// "main", so its work goes there: never into the branch the owner is on now.
#[test]
fn a_branch_switched_while_the_copy_was_made_never_receives_its_work() {
    let dir = tempfile::tempdir().unwrap();
    let (main, worktree) = repo(dir.path());
    let (missions, fake) = setup(&dir);
    fake.w().repo_root = Some(main.clone());
    let project = missions.project_of(WS).unwrap();
    let from = missions.branch_before_copy(&project, "agent");
    assert_eq!(from.as_deref(), Some("main"));
    git(&main, &["checkout", "-q", "-b", "owner-idea"]);
    std::fs::write(main.join("idea.txt"), "idea\n").unwrap();
    git(&main, &["add", "-A"]);
    git(&main, &["commit", "-q", "-m", "idea"]);
    let base = worktree_base(worktree.to_str().unwrap(), None, from.as_deref()).unwrap();
    assert_eq!(base["branch"], "main");
    kept().lock().unwrap().insert(worktree.clone(), base);
    std::fs::write(worktree.join("stripe.txt"), "x\n").unwrap();
    let idea = head(&main);
    let waits = merge_kept(worktree.to_str().unwrap(), "Card");
    assert!(matches!(&waits, GitMerge::Waiting { target, reason: "base_moved", .. } if target == "main"), "{waits:?}");
    assert_eq!(head(&main), idea);
    assert!(!main.join("stripe.txt").exists() && worktree.join("stripe.txt").exists(), "nothing arrives, nothing is lost");
    git(&main, &["checkout", "-q", "main"]);
    assert!(matches!(merge_kept(worktree.to_str().unwrap(), "Card"), GitMerge::Merged { .. }));
    assert!(main.join("stripe.txt").exists() && !main.join("idea.txt").exists());
    // The other way round: git had not started copying yet, so the copy is of the new branch.
    let late = dir.path().join("wt-late");
    git(&main, &["checkout", "-q", "owner-idea"]);
    git(&main, &["worktree", "add", "-q", "-b", "projects/late", late.to_str().unwrap()]);
    assert_eq!(worktree_base(late.to_str().unwrap(), None, Some("main")).unwrap()["branch"], "owner-idea");
}

/// A partial clone downloads a missing file by itself when git is asked for it. The checks read only what
/// is on this computer, on every Git the app accepts: 2.43 stops at `--no-lazy-fetch` as an unknown option.
#[test]
fn a_check_reads_a_partial_clone_without_fetching_what_is_missing() {
    let dir = tempfile::tempdir().unwrap();
    let (main, _) = repo(dir.path());
    let blob = git(&main, &["rev-parse", "HEAD:checkout.txt"]);
    git(&main, &["config", "uploadpack.allowFilter", "true"]);
    git(&main, &["config", "uploadpack.allowAnySHA1InWant", "true"]);
    let url = format!("file://{}{}", if cfg!(windows) { "/" } else { "" }, main.to_str().unwrap().replace('\\', "/"));
    let partial = dir.path().join("partial");
    git(dir.path(), &["clone", "-q", "--no-checkout", "--filter=blob:none", &url, partial.to_str().unwrap()]);
    let missing = || git(&partial, &["rev-list", "--objects", "--missing=print", "HEAD"]).contains(&format!("?{blob}"));
    assert!(missing(), "control: the clone has no content yet");
    let ask = || format!("{blob}\n").into_bytes();
    let read = crate::merge::check_blobs(&partial, ask(), false);
    assert!(read.is_none_or(|out| !String::from_utf8_lossy(&out).contains("card")));
    assert!(missing(), "a check downloaded a file");
    // What is here is read, in the project itself and after git fetched it on the owner's command.
    assert!(String::from_utf8_lossy(&crate::merge::check_blobs(&main, ask(), false).unwrap()).contains("card"));
    git(&partial, &["cat-file", "-e", &blob]);
    assert!(!missing(), "control: git fetches it when it may");
    assert!(String::from_utf8_lossy(&crate::merge::check_blobs(&partial, ask(), false).unwrap()).contains("card"));
}

/// Git names a repository inside the checkout `folder/` until it is added and
/// `folder` after: the owner's yes is for the same work under both names.
#[test]
fn a_yes_holds_when_the_agent_left_a_repository_inside_its_checkout() {
    let dir = tempfile::tempdir().unwrap();
    let (_main, worktree) = repo(dir.path());
    std::fs::write(worktree.join(".env"), "KEY=seen\n").unwrap();
    let inner = worktree.join("sample");
    std::fs::create_dir_all(&inner).unwrap();
    git(&inner, &["init", "-q"]);
    std::fs::write(inner.join("a.txt"), "a\n").unwrap();
    git(&inner, &["add", "a.txt"]);
    git(&inner, &["commit", "-q", "-m", "sample"]);
    let base = kept().lock().unwrap().get(&worktree).cloned();
    let prepare = |choices: &serde_json::Value| crate::merge::prepare(worktree.to_str().unwrap(), "Card payment", base.as_ref(), choices);
    let GitMerge::Held { hash, .. } = prepare(&serde_json::Value::Null) else { panic!("the held file is asked about") };
    let after = prepare(&json!({ hash: "with" }));
    assert!(matches!(after, GitMerge::Ready { .. }), "one yes is enough: {after:?}");
}
