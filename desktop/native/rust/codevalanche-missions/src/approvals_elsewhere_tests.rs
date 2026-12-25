//! `/projects/approvals` is all that a project's tab which is not open in the
//! left bar reads: a command or a scheduled task waiting for the owner's yes
//! is in it, and the signal to read it again is sent when one comes or goes.

use serde_json::json;

use crate::engine::{Missions, Phase};
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::tools;

/// A project that asks the owner first, with an agent whose turn ended.
fn on_ask(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (missions, fake) = setup(dir);
    missions.store.update_project(WS, |p| {
        p.settings.local_access = false;
        p.autonomy = Some(json!({"mode": "controlled"}));
        Ok(())
    }).unwrap();
    let id = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "Done.", 2);
    missions.tick(WS).unwrap();
    (missions, fake, id)
}

#[test]
fn a_command_that_waits_for_the_owner_is_among_the_approvals_of_every_tab() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id) = on_ask(&dir);
    let ask = || tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Ran it.",
        "covers": "Tests pass.", "check": {"kind": "command", "command": "sh check.sh", "protectedPaths": []}})));
    let before = fake.w().owner_cards_changes;
    assert_eq!(ask()["code"], "needs_owner_approval");
    let waiting = missions.approvals_extras(WS)["checkRequests"].clone();
    assert_eq!(waiting.as_array().map(Vec::len), Some(1), "{waiting}");
    assert_eq!(waiting[0]["command"], "sh check.sh");
    assert_eq!(waiting[0]["agentId"], id.as_str());
    let asked = fake.w().owner_cards_changes;
    assert!(asked > before, "a new request sends the signal");
    ask();
    assert_eq!(fake.w().owner_cards_changes, asked, "the same one asked again changes nothing");
    missions.check_action(WS, "check_decline", &json!({"requestId": waiting[0]["id"]})).unwrap();
    assert_eq!(missions.approvals_extras(WS)["checkRequests"], json!([]), "answered: nothing waits");
    assert!(fake.w().owner_cards_changes > asked, "an answer sends the signal");
}

#[test]
fn a_setup_command_that_waits_for_the_owner_is_among_them_too() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _) = on_ask(&dir);
    let before = fake.w().owner_cards_changes;
    assert!(!missions.setup_command_approved(WS, "npm ci").unwrap());
    let waiting = missions.approvals_extras(WS)["checkRequests"].clone();
    assert_eq!((waiting[0]["command"].as_str(), waiting[0]["kind"].as_str()), (Some("npm ci"), Some("setup")), "{waiting}");
    assert!(fake.w().owner_cards_changes > before, "a new request sends the signal");
}

#[test]
fn a_proposed_scheduled_task_and_its_answer_send_the_approvals_signal() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let propose = || missions.propose_routine(WS, Some("run_coord_1"), "Morning check", "Look at the build.", &json!({"preset": "daily", "time": "09:00"})).unwrap();
    let before = fake.w().owner_cards_changes;
    let proposal = propose();
    let proposed = fake.w().owner_cards_changes;
    assert!(proposed > before, "a new proposal sends the signal");
    missions.answer_routine_proposal(WS, &proposal.request_id, false).unwrap();
    assert_eq!(missions.approvals_extras(WS)["routineProposals"], json!([]));
    assert!(fake.w().owner_cards_changes > proposed, "an answer sends the signal");
}
