use codevalanche_agent_runtime::{
    actors::{events::*, ActorEventSink},
    kernel::WireEvent,
    AgentResult, JournalConfig, RuntimeClock, RuntimeStore,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
struct Clock;
impl RuntimeClock for Clock {
    fn now(&self) -> String {
        "2026-10-29T00:00:00.000Z".into()
    }
    fn unix_ms(&self) -> u64 {
        0
    }
}
struct Mapper;
impl ActorEventMapper for Mapper {
    fn result(&self, _: codevalanche_agent_runtime::actors::ActorResult) -> AgentResult<()> { Err(codevalanche_agent_runtime::AgentError::new(501,"private_owner_missing","This test mapper owns public events only")) }
    fn map(&self, event: Value) -> AgentResult<Vec<JournalEvent>> {
        Ok(vec![JournalEvent {
            kind: event["kind"].as_str().unwrap().into(),
            payload: event["payload"].clone(),
        }])
    }
}
#[derive(Default)]
struct Observer(Mutex<Vec<String>>);
impl CommittedEventObserver for Observer {
    fn emit(&self, event: WireEvent) -> AgentResult<()> {
        self.0.lock().unwrap().push(event.json_stringify());
        Ok(())
    }
}
#[test]
fn public_sink_emits_only_exact_durable_commits_and_never_failed_append() {
    let root = PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"),
    );
    let temp = tempfile::tempdir_in(root).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: Clock.now(),
    })
    .unwrap();
    let observer = Arc::new(Observer::default());
    let sink = RuntimeEventSink::new(
        store.clone(),
        "run_fixture".into(),
        Arc::new(Clock),
        Arc::new(Mapper),
        observer.clone(),
    );
    sink.commit(json!({"kind":"run.started","payload":{"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]}})).unwrap();
    let events = store.read_run_for_wire("run_fixture").unwrap();
    assert_eq!(
        *observer.0.lock().unwrap(),
        events
            .iter()
            .map(WireEvent::json_stringify)
            .collect::<Vec<_>>()
    );
    assert!(sink
        .commit(json!({"kind":"not-a-canonical-event","payload":{"secret":"never published"}}))
        .is_err());
    assert_eq!(observer.0.lock().unwrap().len(), 1);
}
