//! M0-8 (n10): a parked Claude child stopped because its account binding,
//! its access or its setup went no longer vanishes in silence. Its background
//! work is kept as dropped, with the reason (and nothing secret), for the
//! conversation to say why it stopped, on every exit (RV1 F3).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, parked::*, ActorAuthority, ActorEventSink, ActorResult, ControlCommand},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentError, AgentResult, RuntimeClock,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU8, Ordering},
    Arc, Mutex,
};
use std::time::Duration;

struct Clock;
impl RuntimeClock for Clock {
    fn now(&self) -> String {
        "2026-11-14T23:00:00.000Z".into()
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
        self.0.lock().unwrap().push(json!({"runId":run,"step":step,"details":details}));
    }
}

/// What goes wrong once the child is parked.
#[derive(Clone, Copy, PartialEq)]
enum Then {
    /// The model's binding says the account changed (FN-2's `account_stale`).
    AccountChanged,
    /// The run's grant is withdrawn (its authority).
    AccessRevoked,
    /// The model's binding went for another cause (a CLI update).
    SetupChanged,
    /// Nothing: the app retires the child.
    Retired,
}
const CURRENT: u8 = 0;
const FAILING: u8 = 1;

struct Grant(Arc<AtomicU8>);
impl ActorAuthority for Grant {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        match self.0.load(Ordering::Acquire) {
            CURRENT => Ok(()),
            _ => Err(AgentError::new(403, "revoked", "revoked")),
        }
    }
}
struct Binding {
    inner: Arc<dyn ModelReservation>,
    state: Arc<AtomicU8>,
    error: fn() -> AgentError,
}
impl ModelReservation for Binding {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        match self.state.load(Ordering::Acquire) {
            CURRENT => Ok(()),
            _ => Err((self.error)()),
        }
    }
}
fn account_changed() -> AgentError {
    let mut error = AgentError::new(409, "native_account_credentials_stale", "native_account_credentials_stale");
    error.details = Some(json!({"reason":"account_changed"}));
    error
}
fn executable_stale() -> AgentError {
    AgentError::new(409, "native_executable_stale", "native_executable_stale")
}

/// Records like the support sink, and can refuse the reports the actor
/// files after its child closed (as a journal past its terminal event does).
struct Sink {
    inner: Arc<support::Sink>,
    refuse_after_close: bool,
}
impl ActorEventSink for Sink {
    fn retain_idle_process(&self) -> bool {
        self.inner.retain_idle_process()
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.inner.commit(event)
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.inner.result(result)
    }
    fn claude_child_report(&self, report: codevalanche_agent_runtime::runtime::claude_failure::ChildReport) -> AgentResult<()> {
        if self.refuse_after_close {
            return Err(AgentError::new(409, "event_after_terminal", "event_after_terminal"));
        }
        self.inner.claude_child_report(report)
    }
}

struct Ended {
    ledger: Arc<NativeParkedLedger>,
    trace: Arc<Trace>,
    completed: actors::ActorCompletion,
    _temp: tempfile::TempDir,
}

fn parked_then(then: Then, refuse_after_close: bool) -> Ended {
    let temp = support::temporary();
    let profile = temp.path().join("profile");
    std::fs::create_dir(&profile).unwrap();
    let trace = Arc::new(Trace::default());
    let ledger = Arc::new(
        NativeParkedLedger::new(profile, 7, "owner".into(), Arc::new(Clock), Arc::new(Live), trace.clone()).unwrap(),
    );
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let recorded = Arc::new(support::Sink::default());
    let (grant, binding) = (Arc::new(AtomicU8::new(CURRENT)), Arc::new(AtomicU8::new(CURRENT)));
    let mut resources = support::resources(temp.path(), runner, recorded.clone());
    resources.authority = Arc::new(Grant(grant.clone()));
    resources.model = Arc::new(Binding {
        inner: resources.model.clone(),
        state: binding.clone(),
        error: if then == Then::SetupChanged { executable_stale } else { account_changed },
    });
    resources.sink = Arc::new(Sink { inner: recorded.clone(), refuse_after_close });
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude-bg"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true,
            mcp: None,
            parked: Some(ParkedContext {
                ledger: ledger.clone(),
                run_id: "run-m08".into(),
                workspace_id: Some("ws".into()),
                conversation_id: Some("conv".into()),
            }),
            plugin: None,
        },
        4,
    );
    support::wait_until(|| recorded.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
    actor
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{}}),
            error: None,
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    support::wait_until(|| actor.handle.is_retained() && ledger.count() == 1);
    match then {
        Then::AccountChanged | Then::SetupChanged => binding.store(FAILING, Ordering::Release),
        Then::AccessRevoked => grant.store(FAILING, Ordering::Release),
        Then::Retired => actor.handle.retire(),
    }
    if then != Then::Retired {
        // P13 (execuție 36): the failed check ends the CLI only; what the
        // agent left running stays until the agent is closed.
        support::wait_until(|| actor.handle.cli_ended());
        assert!(actor.completion.recv_timeout(Duration::from_millis(300)).is_err(), "the Job outlived the CLI");
        actor.handle.retire();
    }
    let completed = actor.completion.recv_timeout(Duration::from_secs(5)).unwrap();
    Ended { ledger, trace, completed, _temp: temp }
}

fn dropped(ended: &Ended) -> Option<DroppedRecord> {
    ended.ledger.conversation_dropped_work("ws", "conv").unwrap()
}

#[test]
fn n10_m0_8_a_parked_child_stopped_for_another_account_leaves_its_work_dropped_with_the_reason() {
    let ended = parked_then(Then::AccountChanged, false);
    assert_eq!(ended.completed.failure.as_deref(), Some("native_account_credentials_stale"));
    assert!(ended.completed.closure_confirmed);
    assert_eq!(ended.ledger.count(), 0, "the process is no longer parked");
    assert_eq!(
        dropped(&ended),
        Some(DroppedRecord { run_id: "run-m08".into(), task_count: 1, reason: "account_changed".into(), closure_confirmed: true, closure_assumed: false, resumed: false }),
        "the conversation still says its background work stopped, and why"
    );
    assert_eq!(ended.ledger.conversation_dropped("ws", "conv").unwrap(), Some(("run-m08".into(), 1)));
    assert_eq!(
        *ended.trace.0.lock().unwrap(),
        vec![json!({"runId":"run-m08","step":"child.background_work_dropped","details":{"taskCount":1,"reason":"account_changed","closureConfirmed":true,"recorded":true}})]
    );
    let records = std::fs::read_dir(ended.ledger.record_path("x").unwrap().parent().unwrap())
        .unwrap()
        .map(|e| std::fs::read_to_string(e.unwrap().path()).unwrap())
        .collect::<String>();
    assert!(!records.contains("private fixture description") && !records.contains("fixture-account"), "{records}");
}

/// RV1 F3: the actor's own reports after the close are refused (a journal
/// past its terminal event); the record is still settled, with the reason.
#[test]
fn n10_m0_8_a_close_whose_reports_are_refused_still_leaves_the_reason() {
    let ended = parked_then(Then::AccountChanged, true);
    assert_eq!(ended.completed.failure.as_deref(), Some("event_after_terminal"));
    assert_eq!(dropped(&ended).map(|work| work.reason), Some("account_changed".into()));
    assert_eq!(ended.trace.0.lock().unwrap().len(), 1);
}

#[test]
fn n10_m0_8_a_parked_child_whose_grant_is_withdrawn_says_access_was_revoked() {
    let ended = parked_then(Then::AccessRevoked, false);
    assert_eq!(ended.completed.failure.as_deref(), Some("revoked"));
    assert_eq!(dropped(&ended).map(|work| work.reason), Some("access_revoked".into()), "a revocation is a real stop, never a silent one");
}

/// RV1 F5: a CLI update is not "access revoked"; it says the setup changed.
#[test]
fn n10_m0_8_a_parked_child_whose_setup_changed_says_so_not_access_revoked() {
    let ended = parked_then(Then::SetupChanged, false);
    assert_eq!(ended.completed.failure.as_deref(), Some("native_executable_stale"));
    assert_eq!(dropped(&ended).map(|work| work.reason), Some("setup_changed".into()));
}

#[test]
fn n10_m0_8_a_parked_child_retired_by_the_app_is_forgotten_as_before() {
    let ended = parked_then(Then::Retired, false);
    assert_eq!(ended.completed.failure, None);
    assert_eq!(dropped(&ended), None);
    assert!(ended.trace.0.lock().unwrap().is_empty());
}

#[test]
fn n10_m0_8_the_ledger_drops_only_its_own_parked_work_and_keeps_only_known_reasons() {
    let temp = support::temporary();
    let trace = Arc::new(Trace::default());
    let ledger = NativeParkedLedger::new(temp.path().into(), 7, "owner".into(), Arc::new(Clock), Arc::new(Live), trace.clone()).unwrap();
    let work = |session: &str, tasks: usize| ParkedWork {
        session_id: session.into(),
        run_id: format!("run-{session}"),
        workspace_id: Some("ws".into()),
        conversation_id: Some(session.into()),
        task_count: tasks,
    };
    ledger.note(&work("idle", 0)).unwrap();
    assert!(!ledger.drop_work("idle", "account_changed", true).unwrap(), "no work, nothing dropped");
    assert!(!ledger.record_path("idle").unwrap().exists(), "an idle record is forgotten");
    ledger.note(&work("busy", 2)).unwrap();
    // RV1 M2: a reason this owner does not write is refused, and nothing changes.
    assert_eq!(ledger.drop_work("busy", "someone@example.com", true).unwrap_err().code, "parked_reason_invalid");
    assert_eq!(read_record(&ledger.record_path("busy").unwrap()).unwrap()["state"], "parked");
    // RV1 F3: a close that could not be confirmed says so.
    assert!(ledger.drop_work("busy", "credentials_missing", false).unwrap());
    assert!(!ledger.drop_work("busy", "account_unreadable", true).unwrap(), "dropped once");
    let busy = ledger.conversation_dropped_work("ws", "busy").unwrap().unwrap();
    assert_eq!((busy.reason.as_str(), busy.closure_confirmed), ("credentials_missing", false));
    // Another owner's record is never rewritten.
    let foreign = ledger.record_path("foreign").unwrap();
    let record = json!({"v":1,"state":"parked","sessionId":"foreign","runId":"run-foreign","workspaceId":"ws","conversationId":"foreign","taskCount":1,"ownerPid":9,"ownerToken":"other","parkedAt":"2026-11-14T22:00:00.000Z","droppedAt":null});
    std::fs::write(&foreign, record.to_string()).unwrap();
    assert!(!ledger.drop_work("foreign", "account_changed", true).unwrap());
    assert_eq!(read_record(&foreign).unwrap()["state"], "parked");
    // An unknown reason written by anything else reads as an ended process.
    let mut odd = record.clone();
    odd["state"] = json!("dropped");
    odd["droppedAt"] = json!("2026-11-14T22:30:00.000Z");
    odd["droppedReason"] = json!("user@example.com");
    std::fs::write(&foreign, odd.to_string()).unwrap();
    assert!(read_record(&foreign).unwrap().get("droppedReason").is_none());
    let read = ledger.conversation_dropped_work("ws", "foreign").unwrap().unwrap();
    // S37-05: a row without `closureConfirmed` was never seen closing: assumed.
    assert_eq!((read.reason.as_str(), read.closure_confirmed, read.closure_assumed), ("process_ended", false, true));
    // RV1 M1: a record that cannot be written still leaves its trace.
    ledger.note(&work("unwritable", 1)).unwrap();
    let path = ledger.record_path("unwritable").unwrap();
    // Deny replacement of the actual record, independent of temporary names.
    let before = std::fs::read(&path).unwrap();
    #[cfg(windows)]
    let _locked = {
        use std::os::windows::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().read(true).share_mode(1).open(&path).unwrap()
    };
    #[cfg(not(windows))]
    std::fs::create_dir(format!("{}.7.tmp", path.display())).unwrap();
    assert!(ledger.drop_work("unwritable", "setup_changed", true).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), before);
    let traced = trace.0.lock().unwrap().clone();
    assert_eq!(traced.len(), 2);
    assert_eq!(traced[0]["details"], json!({"taskCount":2,"reason":"credentials_missing","closureConfirmed":false,"recorded":true}));
    assert_eq!(traced[1]["details"], json!({"taskCount":1,"reason":"setup_changed","closureConfirmed":true,"recorded":false}));
}
