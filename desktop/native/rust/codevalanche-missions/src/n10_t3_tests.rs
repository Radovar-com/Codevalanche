//! n10 T3 (Sol queue row 59, option A): a late observation of an agent's
//! ended run reaches the coordinator exactly once per occurrence, before and
//! after a restart, and never touches the agent's answer, state or run.

use super::*;
use crate::model::{EventKind, Priority};

fn entry(run: &str, n: u64, content: &str) -> Value {
    json!({"occurrenceId": format!("{:064x}", n), "occurrence": n, "runId": run, "toolCallId": "tc", "capabilityId": "external_agent.run",
        "kind": "stderr", "content": content, "at": "2026-11-15T09:00:00.000Z"})
}

fn late_rows(fake: &Fake) -> Vec<String> {
    fake.w().posts.iter().map(|(_, b)| b.clone()).filter(|b| b.ends_with("[codevalanche:missions.agentLateDiagnostic]")).collect()
}

#[test]
fn n10_t3_a_late_native_error_is_told_once_and_the_answer_stands() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let run = agent.run_id.clone().unwrap();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set(&run, Phase::Finished, "The completed answer", 5);
    missions.tick(WS).unwrap();
    let settled = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert!(!matches!(settled.state, AgentState::Working | AgentState::Starting), "control: the turn ended ({:?})", settled.state);
    let coordinator_runs: Vec<String> = fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(r, _)| r.clone()).collect();
    for run in &coordinator_runs {
        fake.finish(run);
    }
    missions.tick(WS).unwrap();
    let started_before = fake.w().started.len();

    fake.w().late.insert(run.clone(), vec![entry(&run, 1, "Stop hook error: synthetic late failure\n")]);
    missions.tick(WS).unwrap();
    // RV4 E-F2: told once complete, a minute after it was first seen.
    assert_eq!(late_rows(&fake).len(), 0, "not while the runtime may still fold chunks into it");
    fake.advance(crate::late_observations::SETTLE_MS - 1);
    missions.tick(WS).unwrap();
    assert_eq!(late_rows(&fake).len(), 0);
    fake.advance(1);
    missions.tick(WS).unwrap();
    assert_eq!(late_rows(&fake).len(), 1, "one row in the coordinator's chat");
    assert!(late_rows(&fake)[0].starts_with(&format!("From Task 0 ({}), run {run}:", agent.conversation_id)));
    let events: Vec<_> = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().into_iter().filter(|i| i.event == Some(EventKind::AppSignal)).collect();
    let delivered: Vec<String> = fake.w().started[started_before..].iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.prompt.clone()).collect();
    assert!(events.len() == 1 || delivered.iter().any(|p| p.contains("synthetic late failure")), "one event for the coordinator");
    if let Some(event) = events.first() {
        assert_eq!(event.priority(), Priority::Inform);
        assert!(event.body.contains("synthetic late failure") && event.body.contains("Its answer is unchanged"), "{}", event.body);
        assert!(event.body.contains("<<<UNTRUSTED"), "the CLI's output is untrusted data");
    }
    let after = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(after.last_answer, settled.last_answer, "the answer stands");
    assert_eq!(after.state, settled.state, "no failure, no restart");
    assert_eq!(after.run_id, settled.run_id);
    assert!(fake.w().started[started_before..].iter().all(|(_, s)| s.role == Role::Coordinator), "no agent run started");
    assert!(fake.w().cancels.is_empty());

    // Exactly once: again, and after a restart of the app.
    missions.tick(WS).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    missions.tick(WS).unwrap();
    assert_eq!(late_rows(&fake).len(), 1, "exactly once per occurrence");

    // A new occurrence is told; an idle agent is read too.
    fake.w().late.get_mut(&run).unwrap().push(entry(&run, 2, "Stop hook error: again\n"));
    missions.tick(WS).unwrap();
    fake.advance(crate::late_observations::SETTLE_MS);
    missions.tick(WS).unwrap();
    assert_eq!(late_rows(&fake).len(), 2);
}
