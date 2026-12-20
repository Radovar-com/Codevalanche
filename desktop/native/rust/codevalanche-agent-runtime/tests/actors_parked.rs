use codevalanche_agent_runtime::{actors::parked::*, AgentResult, RuntimeClock};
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
struct Live;
impl ProcessLiveness for Live {
    fn alive(&self, _: u32) -> AgentResult<bool> {
        Ok(true)
    }
}
#[derive(Default)]
struct Trace(Mutex<Vec<Value>>);
impl ParkedTrace for Trace {
    fn trace(&self, run: &str, step: &str, details: Value) {
        self.0
            .lock()
            .unwrap()
            .push(json!({"runId":run,"step":step,"details":details}));
    }
}
#[test]
fn startup_ledger_matches_ts_same_pid_foreign_owner_and_never_stores_descriptions() {
    let root = PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"),
    );
    let temp = tempfile::tempdir_in(root).unwrap();
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/actors-parked.json"
    ))
    .unwrap();
    let trace = Arc::new(Trace::default());
    let ledger = NativeParkedLedger::new(
        temp.path().into(),
        1,
        "new-owner".into(),
        Arc::new(Clock),
        Arc::new(Live),
        trace.clone(),
    )
    .unwrap();
    let mut record = fixture["record"].clone();
    record["state"] = json!("parked");
    record["droppedAt"] = Value::Null;
    let path = ledger.record_path("fixture-session").unwrap();
    std::fs::write(&path, record.to_string()).unwrap();
    assert_eq!(
        ledger.sweep().unwrap(),
        fixture["result"]["dropped"].as_u64().unwrap() as usize
    );
    let mut dropped: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    dropped["droppedAt"] = json!("<clock>");
    assert_eq!(dropped, fixture["record"]);
    assert_eq!(
        *trace.0.lock().unwrap(),
        fixture["trace"].as_array().unwrap().clone()
    );
    ledger
        .note(&ParkedWork {
            session_id: "owned".into(),
            run_id: "run".into(),
            workspace_id: None,
            conversation_id: None,
            task_count: 3,
        })
        .unwrap();
    assert_eq!(ledger.count(), 1);
    let bytes = std::fs::read_to_string(ledger.record_path("owned").unwrap()).unwrap();
    assert!(!bytes.contains("description"));
    ledger.forget("owned").unwrap();
    assert_eq!(ledger.count(), 0);
}

/// S37-05 (RV1 N1 on S37-04): background work that ended because the app's
/// last process went away was never seen closing. Its row has no
/// `closureConfirmed`: it reads as assumed, never as confirmed. Rows the app
/// wrote when it stopped the work keep what it saw.
#[test]
fn n10_s37_05_work_that_ended_with_the_app_is_assumed_closed_not_confirmed() {
    let root = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    let temp = tempfile::tempdir_in(root).unwrap();
    let ledger = NativeParkedLedger::new(temp.path().into(), 1, "new-owner".into(), Arc::new(Clock), Arc::new(Live), Arc::new(Trace::default())).unwrap();
    let row = |session: &str, conversation: &str, state: &str, closure: Option<bool>| {
        let mut record = json!({"v":1,"state":state,"sessionId":session,"runId":format!("run-{session}"),"workspaceId":"ws","conversationId":conversation,
            "taskCount":2,"ownerPid":1,"ownerToken":"foreign-owner","parkedAt":"2026-10-29T00:00:00.000Z"});
        if state == "dropped" {
            record["droppedAt"] = json!("2026-10-29T00:00:00.000Z");
        }
        if let Some(closure) = closure {
            record["closureConfirmed"] = json!(closure);
            record["droppedReason"] = json!("access_revoked");
        }
        std::fs::write(ledger.record_path(session).unwrap(), record.to_string()).unwrap();
    };
    // The old app's row, still parked: its owner (same pid) is gone.
    row("parked", "c-parked", "parked", None);
    // The same row after a sweep, and an older row without the field.
    row("swept", "c-swept", "dropped", None);
    // Rows the app wrote when it stopped the work itself.
    row("seen", "c-seen", "dropped", Some(true));
    row("unseen", "c-unseen", "dropped", Some(false));
    let read = |conversation: &str| ledger.conversation_dropped_work("ws", conversation).unwrap().unwrap();
    for conversation in ["c-parked", "c-swept"] {
        let work = read(conversation);
        assert!(!work.closure_confirmed, "{conversation}: no one saw it close, yet it reads as confirmed (S37-05)");
        assert!(work.closure_assumed, "{conversation}");
    }
    assert!(read("c-seen").closure_confirmed && !read("c-seen").closure_assumed);
    assert!(!read("c-unseen").closure_confirmed && !read("c-unseen").closure_assumed);
}

/// n10 A1-R1 (K3.1, K3.3): the tasks a conversation's parked sessions still
/// report; `None` (cannot say) when nothing of that conversation is parked,
/// never an invented zero.
#[test]
fn n10_a1_r1_tasks_of_a_conversation_come_from_its_parked_sessions() {
    let root = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    let temp = tempfile::tempdir_in(root).unwrap();
    let ledger =
        NativeParkedLedger::new(temp.path().into(), 1, "owner".into(), Arc::new(Clock), Arc::new(Live), Arc::new(Trace::default())).unwrap();
    let work = |session: &str, conversation: &str, task_count| ParkedWork {
        session_id: session.into(),
        run_id: "run".into(),
        workspace_id: Some("ws".into()),
        conversation_id: Some(conversation.into()),
        task_count,
    };
    assert_eq!(ledger.tasks_of_conversation("c1"), None, "nothing parked: cannot say");
    ledger.note(&work("s1", "c1", 2)).unwrap();
    ledger.note(&work("s2", "c2", 5)).unwrap();
    assert_eq!(ledger.tasks_of_conversation("c1"), Some(2));
    ledger.note(&work("s1", "c1", 0)).unwrap();
    assert_eq!(ledger.tasks_of_conversation("c1"), Some(0), "the tasks ended: observed zero");
    ledger.forget("s1").unwrap();
    assert_eq!(ledger.tasks_of_conversation("c1"), None);
    assert_eq!(ledger.tasks_of_conversation("c2"), Some(5));
}
