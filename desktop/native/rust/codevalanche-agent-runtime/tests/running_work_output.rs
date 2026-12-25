//! The live list of running work while an answer streams: what the runs only
//! write is read at most once a second, never lost, and never holds back a
//! change of what a run is.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::http::runs::service::{RunningWorkObservation, RunsService};
use std::time::{Duration, Instant};

const RUN: &str = "run_writing";
/// The agent's own work: what it writes belongs to it.
fn of_the_agent(fields: Value) -> Value {
    let mut payload = json!({"toolCallId": "agent", "capabilityId": "external_agent.run", "providerId": "external-agent"});
    payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
    payload
}

fn now() -> String {
    codevalanche_agent_runtime::RuntimeClock::now(&codevalanche_agent_runtime::RealClock)
}

struct List {
    runtime: Arc<NativeRuntime>,
    observation: RunningWorkObservation,
    _temp: tempfile::TempDir,
}
impl List {
    /// The list as a window opens it, with one run already on it.
    fn open() -> Self {
        // The startup jobs would hold the store until a Studio window reports in.
        std::env::set_var(codevalanche_agent_runtime::runtime::startup_reconciliation::ENV, "0");
        let (temp, runtime, context, _, _) = execution_fixture(Arc::new(NativeActors), false);
        runtime
            .store
            .append(
                RUN,
                "run.started",
                &json!({
                    "actor": {"id": context.projects.owner_id, "kind": "local_user"},
                    "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", temp.path().display()), "conversationId": "conversation_fixture"},
                    "nativeRunBinding": {"tenantId": context.projects.tenant_id, "userId": context.projects.owner_id},
                    "permissionSnapshot": []
                }),
                &now(),
            )
            .unwrap();
        runtime.store.append(RUN, "tool.requested", &of_the_agent(json!({"toolInput": {}})), &now()).unwrap();
        let (_, observation) = Arc::new(RunsService::new(runtime.clone()))
            .open_running_work_observation(context, true)
            .unwrap()
            .unwrap();
        Self { runtime, observation, _temp: temp }
    }
    fn commit(&self, kind: &str, payload: Value) -> u64 {
        self.runtime.store.append(RUN, kind, &payload, &now()).unwrap()["seq"].as_u64().unwrap()
    }
    fn write(&self, text: &str) -> u64 {
        self.commit("evidence.added", of_the_agent(json!({"kind": "stream_json", "content": text})))
    }
    fn next(&mut self, wait: Duration) -> Option<Value> {
        let frame = self.observation.wait_change(wait).unwrap()?;
        let rows = frame.running["runs"].as_array().unwrap();
        Some(rows.iter().find(|row| row["runId"] == RUN).cloned().unwrap_or(Value::Null))
    }
}

#[test]
fn output_is_read_once_a_second_and_its_last_piece_is_always_read() {
    let mut list = List::open();
    let began = Instant::now();
    let mut reads = 0;
    for piece in 0..100 {
        list.write(&format!("piece {piece}"));
        reads += usize::from(list.next(Duration::ZERO).is_some());
    }
    let took = began.elapsed();
    println!("100 pieces in {took:?}: the list was read {reads} times");
    assert!(reads <= 1 + took.as_secs() as usize, "read {reads} times in {took:?}");
    // Nothing is committed after this one: the wait itself brings it.
    let last = list.write("the last piece");
    let row = list.next(Duration::from_secs(5)).expect("the last piece is read");
    assert_eq!(row["lastSeq"], last);
    assert!(list.next(Duration::ZERO).is_none(), "nothing is left to read");
}

#[test]
fn a_change_of_the_run_is_read_at_once_in_the_middle_of_output() {
    let mut list = List::open();
    for (kind, payload) in [
        ("tool.requested", json!({"toolCallId": "tool", "capabilityId": "external_agent.run", "providerId": "external-agent", "toolInput": {}})),
        ("run.cancel.requested", json!({})),
        // Cut off by the Stop: a tool that fails without one takes its run off the list.
        ("tool.failed", json!({"toolCallId": "tool", "capabilityId": "external_agent.run", "providerId": "external-agent", "error": {"code": "stopped", "message": "stopped"}})),
        ("tool.failed", of_the_agent(json!({"error": {"code": "stopped", "message": "stopped"}}))),
        ("run.cancelled", json!({})),
    ] {
        list.write("before the change");
        assert!(list.next(Duration::ZERO).is_none(), "{kind}: output alone waits its turn");
        let sequence = list.commit(kind, payload);
        let row = list.next(Duration::ZERO).unwrap_or_else(|| panic!("{kind} is read at once"));
        if kind == "run.cancelled" {
            assert!(row.is_null(), "a run that ended leaves the list");
        } else {
            assert_eq!(row["lastSeq"], sequence, "{kind}");
        }
    }
}

#[test]
fn a_change_wakes_a_list_that_is_waiting_out_its_second() {
    let mut list = List::open();
    list.write("before the change");
    let runtime = list.runtime.clone();
    let (sent, waited) = std::thread::scope(|scope| {
        let waiting = scope.spawn(move || {
            let row = list.next(Duration::from_secs(5)).expect("the change is read");
            (row, Instant::now())
        });
        runtime.store.append(RUN, "run.cancel.requested", &json!({}), &now()).unwrap();
        let sent = Instant::now();
        let (row, seen) = waiting.join().unwrap();
        assert_eq!(row["cancelRequested"], true);
        (sent, seen)
    });
    assert!(waited.saturating_duration_since(sent) < Duration::from_millis(500), "not left for the next read of output");
}
