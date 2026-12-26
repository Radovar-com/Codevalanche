//! n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026, 07:28Z): a message to an
//! agent does not void its verification (it did under A1, K4.2). The pass is
//! checked again only when the agent actually changed files after it: the
//! work in its checkout (its commits, edits and new files) is not what was
//! verified any more.

use serde_json::json;

use super::n10_s1_tests::{lab, write, Lab};
use super::WS;
use crate::turns::{TurnEnd, TurnOrigin};

/// The pass, with a file the owner must look at so the work stays in its
/// checkout whatever the merge does (held, K5/D6).
fn passed(lab: &Lab) {
    write(&lab.wt.join(".env"), "API_KEY=fake-test-value\n");
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    assert_eq!(verification(lab), "passed");
    // D1's path (a read check) stores what was verified (integrator, RV1).
    let summary = lab.missions.project_of(WS).unwrap().settings.agent_checks.get(&lab.id).cloned().unwrap();
    assert!(summary["work"].is_string(), "{summary}");
}

fn verification(lab: &Lab) -> String {
    lab.missions.agent_dimensions(WS, &lab.id).unwrap().verification
}

fn summary_passed(lab: &Lab) -> bool {
    lab.missions.project_of(WS).unwrap().settings.agent_checks.get(&lab.id).is_some_and(|c| c["outcome"] == "passed")
}

/// A turn of `origin` in the agent's conversation, during which `work` runs.
fn turn(lab: &Lab, run: &str, origin: TurnOrigin, work: impl FnOnce()) {
    let conversation = lab.missions.store.agent(&lab.id).unwrap().unwrap().conversation_id;
    lab.missions.on_agent_turn_started(WS, &conversation, run, origin, None).unwrap();
    work();
    lab.missions.on_agent_turn_finished(WS, &conversation, run, TurnEnd::Finished, "answered", None, None, None, json!({})).unwrap();
}

#[test]
fn n10_nativ_an_owner_message_does_not_void_a_pass() {
    let lab = lab();
    passed(&lab);
    turn(&lab, "owner-run", TurnOrigin::Owner, || {});
    assert_eq!(verification(&lab), "passed", "a message alone voids nothing");
    assert!(summary_passed(&lab));
}

#[test]
fn n10_nativ_a_turn_of_the_agents_own_cli_does_not_void_a_pass() {
    let lab = lab();
    passed(&lab);
    turn(&lab, "harness-run", TurnOrigin::Harness, || {});
    assert_eq!(verification(&lab), "passed");
}

#[test]
fn n10_nativ_a_file_the_agent_edits_after_the_pass_makes_it_stale() {
    let lab = lab();
    passed(&lab);
    turn(&lab, "owner-run", TurnOrigin::Owner, || write(&lab.wt.join("src/a.rs"), "fn a() { 2 }\nfn b() {}\n"));
    assert_eq!(verification(&lab), "stale");
    assert!(!summary_passed(&lab), "checked again before anything merges");
}

#[test]
fn n10_nativ_a_new_file_after_the_pass_makes_it_stale() {
    let lab = lab();
    passed(&lab);
    turn(&lab, "owner-run", TurnOrigin::Owner, || write(&lab.wt.join("src/new.rs"), "fn n() {}\n"));
    assert_eq!(verification(&lab), "stale");
}

#[test]
fn n10_nativ_a_commit_after_the_pass_makes_it_stale() {
    let lab = lab();
    passed(&lab);
    turn(&lab, "harness-run", TurnOrigin::Harness, || {
        write(&lab.wt.join("src/b.rs"), "fn c() {}\n");
        super::n10_s1_tests::git(&lab.wt, &["add", "src/b.rs"]);
        super::n10_s1_tests::git(&lab.wt, &["commit", "-q", "-m", "more"]);
    });
    assert_eq!(verification(&lab), "stale");
}

#[test]
fn n10_nativ_a_coordinator_message_does_not_void_a_pass() {
    let lab = lab();
    passed(&lab);
    lab.missions.message_agent(WS, &lab.id, "Also say what you tested.", false).unwrap();
    let run = lab.missions.store.agent(&lab.id).unwrap().unwrap().run_id.unwrap_or_default();
    assert!(!run.is_empty() && run != "run_1", "the message started a turn: {run}");
    lab.fake.set(&run, crate::engine::Phase::Finished, "Said it.", 9);
    lab.missions.tick(WS).unwrap();
    assert_eq!(verification(&lab), "passed", "the message, its turn and its end void nothing");
    assert!(summary_passed(&lab));
}

/// An agent without a checkout of its own works in the project's repository:
/// its files are there (no checkout, no repository: unknown).
#[test]
fn n10_nativ_the_files_of_an_agent_in_the_project_folder_are_the_projects_repository() {
    use crate::repo_choice::files_checkout_of;
    use crate::repo_roots::RepoChoice;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let repo = || RepoChoice::Repo { root: root.clone(), relative: Default::default(), announce: false };
    assert_eq!(files_checkout_of(Some("/w/own"), || unreachable!()), Some("/w/own".into()));
    assert_eq!(files_checkout_of(None, repo), Some(root.clone()));
    assert_eq!(files_checkout_of(None, || RepoChoice::Repo { root: Default::default(), relative: Default::default(), announce: false }), None, "never the app's own folder");
    assert_eq!(files_checkout_of(None, || RepoChoice::Folder { code: crate::repo_roots::NOT_FOUND_CODE }), None);
    // The same files give the same print; one changed byte does not.
    super::n10_s1_tests::repo(dir.path());
    let shop = dir.path().join("shop");
    let first = crate::merge::work_fingerprint(&shop).unwrap();
    assert_eq!(crate::merge::work_fingerprint(&shop), Some(first.clone()));
    write(&shop.join("README.md"), "# shop!\n");
    assert_ne!(crate::merge::work_fingerprint(&shop), Some(first));
    assert_eq!(crate::merge::work_fingerprint(dir.path()), None, "no git checkout");
}

/// RV1 F1: the ordinary path, with nothing held. The pass merges by itself:
/// the app commits the agent's work in its checkout and delivers it; the
/// checkout stays for the owner (G3b.5: only the owner's own close removes
/// it). A later start may still get a new one. All of that is the app's own
/// doing, not the agent's change, so a message after it still voids nothing.
#[test]
fn n10_nativ_the_apps_own_merge_commit_does_not_void_a_pass() {
    let lab = lab();
    lab.fake.w().repo_root = Some(lab.main.clone());
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.pass();
    let merge = lab.missions.project_of(WS).unwrap().settings.agent_merges.get(&lab.id).cloned().unwrap_or_default();
    assert_eq!(merge["state"], "delivered", "the merge ran by itself: {merge}");
    assert!(lab.missions.store.agent(&lab.id).unwrap().unwrap().worktree_path.is_some(), "G3b.5: the app's merge keeps its checkout");
    turn(&lab, "owner-run", TurnOrigin::Owner, || {});
    assert_eq!(verification(&lab), "passed", "the app's merge commit is not the agent's change");
    assert!(summary_passed(&lab));
    // Its next start gets a new checkout of the project's branch: the app's too.
    let next = lab.dir.path().join("wt-next");
    super::n10_s1_tests::git(&lab.main, &["worktree", "add", "-q", "-b", "projects/next", next.to_str().unwrap()]);
    lab.missions.remember_merge_base(WS, &lab.id, next.to_str().unwrap(), None);
    let path = next.to_str().unwrap().to_owned();
    lab.missions.store.update_agent(&lab.id, None, move |a| { a.worktree_path = Some(path.clone()); Ok(()) }).unwrap();
    turn(&lab, "owner-run-2", TurnOrigin::Owner, || {});
    assert_eq!(verification(&lab), "passed", "a new checkout made by the app is not the agent's change");
    // The agent's own edit there still makes it stale.
    turn(&lab, "owner-run-3", TurnOrigin::Owner, || write(&next.join("src/a.rs"), "fn a() { 3 }\nfn b() {}\n"));
    assert_eq!(verification(&lab), "stale");
}

/// RV1 F1: only a pass on the files as they were just before the app's change
/// follows it; one the agent already changed is not carried over.
#[test]
fn n10_nativ_the_apps_change_never_carries_over_an_agents_change() {
    let lab = lab();
    passed(&lab);
    let before = lab.missions.project_of(WS).unwrap().settings.agent_checks[&lab.id]["work"].as_str().unwrap().to_owned();
    lab.missions.follow_the_apps_change(WS, &lab.id, Some("something else".into()), Some("after".into())).unwrap();
    assert_eq!(lab.missions.project_of(WS).unwrap().settings.agent_checks[&lab.id]["work"], before.as_str(), "not what was verified");
    lab.missions.follow_the_apps_change(WS, &lab.id, Some(before.clone()), None).unwrap();
    assert_eq!(lab.missions.project_of(WS).unwrap().settings.agent_checks[&lab.id]["work"], before.as_str(), "nothing known after");
    lab.missions.follow_the_apps_change(WS, &lab.id, Some(before), Some("after".into())).unwrap();
    assert_eq!(lab.missions.project_of(WS).unwrap().settings.agent_checks[&lab.id]["work"], "after");
}

/// A-1 (CONTRACT-rust v2) with G3b.5: a pass with nothing to deliver. The
/// app keeps the agent's checkout (only the owner's own close removes it); a
/// message turn with no change still leaves the pass standing, and the
/// owner's files in the project folder are not the agent's change.
#[test]
fn n10_nativ_a_checkout_released_with_nothing_to_deliver_keeps_the_pass() {
    let lab = lab();
    lab.fake.w().repo_root = Some(lab.main.clone());
    // The project folder is not the checkout: the owner's own file is there.
    write(&lab.main.join("owner-notes.txt"), "mine\n");
    lab.pass();
    assert_eq!(verification(&lab), "passed");
    let merge = lab.missions.project_of(WS).unwrap().settings.agent_merges.get(&lab.id).cloned().unwrap_or_default();
    assert!(merge["state"] != "delivered", "nothing to deliver: {merge}");
    assert!(lab.missions.store.agent(&lab.id).unwrap().unwrap().worktree_path.is_some(), "G3b.5: its checkout is kept");
    turn(&lab, "owner-run", TurnOrigin::Owner, || {});
    assert_eq!(verification(&lab), "passed", "a turn with no change voids nothing");
    assert!(summary_passed(&lab));
    turn(&lab, "owner-run-2", TurnOrigin::Owner, || write(&lab.main.join("owner-notes.txt"), "mine, again\n"));
    assert_eq!(verification(&lab), "passed", "the owner's file in the project folder is not the agent's change");
    turn(&lab, "owner-run-3", TurnOrigin::Owner, || write(&lab.wt.join("src/a.rs"), "fn a() { 9 }\nfn b() {}\n"));
    assert_eq!(verification(&lab), "stale", "its own edit in its checkout still counts");
}

/// The owner talks to the agent directly (owner_actions on_direct_agent_turn):
/// decision 2A (MANDAT-FINAL.md:3269) and X14. A direct message alone leaves
/// the pass; a direct turn that changes files makes it stale at turn end.
fn direct_turn(lab: &Lab, run: &str, work: impl FnOnce()) {
    let conversation = lab.missions.store.agent(&lab.id).unwrap().unwrap().conversation_id;
    lab.missions.on_direct_agent_turn(WS, &conversation, run).unwrap();
    work();
    lab.missions.on_agent_turn_finished(WS, &conversation, run, TurnEnd::Finished, "answered", None, None, None, json!({})).unwrap();
}

#[test]
fn n10_nativ_un_mesaj_direct_fara_fisiere_schimbate_nu_anuleaza_verificarea() {
    let lab = lab();
    passed(&lab);
    direct_turn(&lab, "direct-run", || {});
    assert_eq!(verification(&lab), "passed", "decizia 2A: un mesaj al lui Maintainer nu anulează verificarea");
    assert!(summary_passed(&lab));
}

#[test]
fn n10_nativ_o_tura_directa_care_schimba_fisiere_face_verificarea_veche() {
    let lab = lab();
    passed(&lab);
    direct_turn(&lab, "direct-run", || write(&lab.wt.join("src/a.rs"), "fn a() { 3 }\nfn b() {}\n"));
    assert_eq!(verification(&lab), "stale", "X14/2A: agentul a schimbat fișiere după verificare, deci e reverificat");
    assert!(!summary_passed(&lab), "rezumatul vechi nu mai spune «verificat»");
}
