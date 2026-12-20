//! B4 (mandate "ordinea mesajelor", 5 Dec 2026): Reopen on a closed worker is
//! one transition, one revision more and one audit event, together, once per
//! intent.
use std::sync::Arc;

use crate::engine_tests::{setup, start, Fake, WS};
use crate::store_tests::open;
use crate::*;

fn closed_worker(dir: &tempfile::TempDir) -> (Missions, Fake, String, u64) {
    let (missions, fake) = setup(dir);
    let id = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_1", Phase::Finished, "Built the page.", 2);
    missions.tick(WS).unwrap();
    missions.close_agents_by_owner(WS, &[id.clone()]).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert!(agent.state.is_closed(), "{agent:?}");
    (missions, fake, id, agent.revision)
}

fn reopen_audits(missions: &Missions, id: &str) -> usize {
    missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().iter()
        .filter(|i| i.kind == format!("owner:{id}") && i.body.contains("reopened")).count()
}

fn messages_to(missions: &Missions, id: &str) -> usize {
    missions.store.pending_inbox(WS, id).unwrap().len()
}

#[test]
fn b4_the_historical_two_step_reopen_is_the_409() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, id, revision) = closed_worker(&dir);
    // What the band sent until now: the owner action first, then Reopen with the revision it read.
    missions.task_action(WS, &id, Some(revision), "owner_reopened", None).unwrap();
    let refused = missions.task_action(WS, &id, Some(revision), "reopen", None).unwrap_err();
    assert_eq!(refused.code, "projects_task_revision_stale");
    let current = refused.current.expect("the conflict carries the task as it is now");
    assert_eq!(current["readRevision"], revision);
    assert_eq!(current["assignmentRevision"], revision + 1);
}

#[test]
fn b4_one_reopen_is_one_transition_one_revision_and_one_audit_once_per_intent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, id, revision) = closed_worker(&dir);
    // As the app runs it: the poll starts queued work, never the click itself.
    missions.set_launch_on_poll(true);
    let audits_before = reopen_audits(&missions, &id);
    let reopened = missions.task_action_intent(WS, &id, Some(revision), "reopen", None, Some("intent-1")).unwrap();
    assert_eq!(reopened.revision, revision + 1, "one revision more");
    assert_eq!(reopened.state, AgentState::Queued, "one transition");
    assert_eq!(reopen_audits(&missions, &id), audits_before + 1, "the audit event, in the same click");
    assert_eq!(messages_to(&missions, &id), 1);
    // Double click / lost reply: the same intent with the revision it read.
    let again = missions.task_action_intent(WS, &id, Some(revision), "reopen", None, Some("intent-1")).unwrap();
    assert_eq!(again.revision, revision + 1);
    assert_eq!(reopen_audits(&missions, &id), audits_before + 1);
    assert_eq!(messages_to(&missions, &id), 1);
    // After a restart too.
    drop(missions);
    let restarted = Missions::new(open(&dir), Arc::new(fake));
    let after = restarted.task_action_intent(WS, &id, Some(revision), "reopen", None, Some("intent-1")).unwrap();
    assert_eq!(after.revision, revision + 1);
    assert_eq!(messages_to(&restarted, &id), 1);
    // Another window that read the old revision, with its own intent: a real conflict, with what changed.
    let refused = restarted.task_action_intent(WS, &id, Some(revision), "reopen", None, Some("intent-2")).unwrap_err();
    assert_eq!(refused.code, "projects_task_revision_stale");
    assert_eq!(refused.current.unwrap()["assignmentRevision"], revision + 1);
    assert_eq!(messages_to(&restarted, &id), 1);
}
