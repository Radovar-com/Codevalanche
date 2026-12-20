//! Z2 (3 Dec 2026): the app closed or fell during "Undo merge". `git
//! revert` runs with the owner's hooks (up to 10 minutes); git is not stopped
//! with the app, so it finishes the reverse commit in the project folder while
//! the merge is still stored as delivered. The crash is simulated by leaving
//! on disk exactly that: the reverse commit git makes, and the stored state
//! of before the click.

use serde_json::json;

use super::n10_s1_tests::{git, head, lab, write, Lab};
use super::WS;

/// A delivered merge, then the reverse commit the outliving git made.
fn undo_made_while_the_app_was_down() -> (Lab, String) {
    let lab = lab();
    write(&lab.wt.join("src/a.rs"), "fn a() { 1 }\nfn b() {}\n");
    lab.deliver();
    assert_eq!(lab.state(), "delivered", "{}", lab.merge());
    let commit = lab.merge()["commit"].as_str().unwrap().to_owned();
    git(&lab.main, &["revert", "--no-edit", &commit]);
    assert_eq!(lab.state(), "delivered", "nothing was recorded: the app was down");
    (lab, commit)
}

#[test]
fn z2_b_3d_an_undo_git_finished_while_the_app_was_down_is_recorded_on_the_next_pass() {
    let (lab, commit) = undo_made_while_the_app_was_down();
    let revert = head(&lab.main);
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["triedMs"] = json!(0); Ok(()) }).unwrap();
    let project = lab.missions.project_of(WS).unwrap();
    lab.missions.retry_merges(&project).unwrap();
    let merge = lab.merge();
    assert_eq!(merge["state"], "undone", "the card must not say merged with an Undo refused forever: {merge}");
    assert_eq!(merge["revert"], revert, "the reverse commit is kept, so Merge again reverses it in the copy");
    assert_eq!(merge["commit"], commit);
    assert_eq!(head(&lab.main), revert, "nothing more was done in the project folder");
    assert!(lab.rows().last().unwrap().contains("missions.mergeUndone]"), "Merge again is offered");
}

#[test]
fn z2_b_3d_undo_clicked_again_after_the_crash_records_it_and_reverts_nothing_twice() {
    let (lab, _) = undo_made_while_the_app_was_down();
    let revert = head(&lab.main);
    lab.act("merge_undo").expect("the merge is undone already: no refusal");
    assert_eq!(lab.state(), "undone");
    assert_eq!(lab.merge()["revert"], revert);
    assert_eq!(head(&lab.main), revert, "no second reverse commit");
}

#[test]
fn z2_b_3d_a_reverse_commit_reversed_again_leaves_the_merge_delivered() {
    let (lab, _) = undo_made_while_the_app_was_down();
    let revert = head(&lab.main);
    git(&lab.main, &["revert", "--no-edit", &revert]);
    let id = lab.id.clone();
    lab.missions.store.update_project(WS, move |p| { p.settings.agent_merges.get_mut(&id).unwrap()["triedMs"] = json!(0); Ok(()) }).unwrap();
    let project = lab.missions.project_of(WS).unwrap();
    lab.missions.retry_merges(&project).unwrap();
    assert_eq!(lab.state(), "delivered", "the work is in the branch again: {}", lab.merge());
}
