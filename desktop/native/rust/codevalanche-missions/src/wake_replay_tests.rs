//! A coordinator launch can reach the runtime before the tool saves its answer.
//! Keep the real SQLite store and the fake runtime's actual admissions across restart.

use super::*;

const START: &str = "missions_start_agents";

fn request(instructions: &str) -> Value {
    json!({"title": "Receipt", "instructions": instructions})
}

fn launch(m: &Missions, run: &str, call: &str, agents: Vec<Value>) -> Value {
    tools::call_in_run(m, WS, Some(run), call, START, &args(json!({"agents": agents})))
}

fn interrupt(dir: &tempfile::TempDir) -> (Missions, Fake, String, String) {
    let (m, f) = setup(dir);
    f.set("run_coord_1", Phase::Running, "", 1);
    let agent = m
        .start_agents(WS, "starter", vec![("Starter".into(), "Send two events".into())])
        .unwrap()
        .remove(0);
    for body in ["One", "Two"] {
        m.store.push_inbox(WS, COORDINATOR, &agent.agent_id, body).unwrap();
    }
    f.set("run_coord_1", Phase::Finished, "", 2);
    m.tick(WS).unwrap();
    let run = f.w().started.iter().find(|(_, s)| s.role == Role::Coordinator).unwrap().0.clone();
    let batch = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
    let before = f.started_len();
    f.w().stop_after_agent_admission = true;
    let cut = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        launch(&m, &run, "first", vec![request("Record once.")])
    }));
    assert!(cut.is_err());
    assert_eq!(f.agent_starts_since(before), 1);
    assert_eq!(
        m.store.family_tool_calls(WS, &batch.families()).unwrap(),
        [(START.to_owned(), Value::Null)]
    );
    let id = m
        .store
        .agents(WS)
        .unwrap()
        .into_iter()
        .find(|a| a.title == "Receipt")
        .unwrap()
        .agent_id;
    assert_eq!(m.started_by_run(WS).unwrap()[&id], run);
    let store = m.store.clone();
    drop(m);
    (Missions::new(store, Arc::new(f.clone())), f, run, id)
}

fn resend(m: &Missions, f: &Fake, first: &str) -> String {
    let original = m.wake_batch_of_run(WS, first).unwrap().unwrap();
    let before = f.started_len();
    f.w().classes.insert("provider_timeout".into(), FailureClass::Transient);
    f.w().runs.insert(
        first.into(),
        Observation {
            phase: Phase::Failed,
            answer: String::new(),
            error: Some("provider_timeout: interrupted wake".into()),
            seq: 2,
        },
    );
    for _ in 0..10 {
        m.tick(WS).unwrap();
        let wake = f.w().started[before..]
            .iter()
            .find(|(_, s)| s.role == Role::Coordinator)
            .map(|(r, _)| r.clone());
        if let Some(run) = wake {
            let batch = m.wake_batch_of_run(WS, &run).unwrap().unwrap();
            assert_ne!(batch.id, original.id);
            assert_eq!(batch.families(), original.families());
            assert_eq!(batch.event_ids, original.event_ids);
            assert_eq!(f.agent_starts_since(before), 0);
            return run;
        }
        f.advance_for_tests(300_000);
    }
    panic!("expected the original events in a new wake");
}

#[test]
fn same_run_new_call_keeps_the_unfinished_claim() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f, run, _) = interrupt(&dir);
    let before = f.started_len();
    for call in ["retry", "retry-again"] {
        let reply = launch(&m, &run, call, vec![request("Record once.")]);
        assert_eq!(f.agent_starts_since(before), 0, "{reply}");
        assert_eq!(reply["ok"], false, "{reply}");
        assert_eq!(reply["error"], text::TOOL_OUTCOME_UNKNOWN);
        m.tick(WS).unwrap();
    }
    assert_eq!(m.store.agents(WS).unwrap().len(), 2);
}

#[test]
fn same_run_reworded_start_without_admission_receipt_is_not_success() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f, run, _) = interrupt(&dir);
    let before = f.started_len();
    let reply = launch(&m, &run, "reworded", vec![request("Record once!")]);
    assert_eq!(f.agent_starts_since(before), 0, "{reply}");
    assert_eq!(reply["error"], text::TOOL_OUTCOME_UNKNOWN, "{reply}");
    let fresh = launch(&m, &run, "new", vec![json!({"title":"Other","instructions":"Record once!"})]);
    assert_eq!(fresh["ok"], true, "{fresh}");
    assert_eq!(f.agent_starts_since(before), 1);
    // A confirmed launch in this run does not belong to the unfinished call.
    let repeat = launch(
        &m,
        &run,
        "deliberate",
        vec![json!({"title":"Other","instructions":"Record again."})],
    );
    assert_eq!(repeat["ok"], true, "{repeat}");
    assert_ne!(fresh["agents"][0]["id"], repeat["agents"][0]["id"]);
    assert_eq!(f.agent_starts_since(before), 2);
}

#[test]
fn resent_events_reuse_the_admitted_agent_even_with_new_instructions() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f, run, id) = interrupt(&dir);
    let next = resend(&m, &f, &run);
    let before = f.started_len();
    let reply = launch(&m, &next, "reworded", vec![request("Record once!")]);
    assert_eq!(f.agent_starts_since(before), 0, "{reply}");
    assert_eq!(reply["replayed"], true, "{reply}");
    assert_eq!(reply["agents"][0]["id"], id);
    let mixed = launch(
        &m,
        &next,
        "mixed",
        vec![request("Record once"), json!({"title":"New","instructions":"Make a copy"})],
    );
    assert_eq!(mixed["ok"], true, "{mixed}");
    assert_eq!(mixed["agents"][0]["id"], id);
    assert_eq!(mixed["agents"][1]["title"], "New");
    assert_eq!(f.agent_starts_since(before), 1);
}

#[test]
fn independent_events_can_start_an_agent_with_the_same_title() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f, run, id) = interrupt(&dir);
    let e = m.store.push_inbox(WS, COORDINATOR, &id, "Unrelated event").unwrap();
    let project = m.store.project(WS).unwrap().unwrap();
    let mut start = f.w().started.iter().find(|(r, _)| r == &run).unwrap().1.clone();
    start.prompt = "New request".into();
    let batch = m.store.prepare_wake(&project, vec![e], start).unwrap();
    assert!(!batch.inherited());
    let before = f.started_len();
    let other = tools::call_in_batch(
        &m,
        WS,
        &batch.id,
        "different-run",
        "fresh",
        START,
        &args(json!({"agents":[request("Record once.")]})),
    );
    assert_eq!(other["ok"], true, "{other}");
    assert!(other.get("replayed").is_none());
    assert_ne!(other["agents"][0]["id"], id);
    assert_eq!(f.agent_starts_since(before), 1);
}
