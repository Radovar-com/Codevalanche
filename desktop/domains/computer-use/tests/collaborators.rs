mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_host::*;
use codevalanche_computer_use_protocol::*;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, atomic::AtomicUsize};
use support::*;

#[derive(Default)]
struct Records {
    activity: Mutex<Vec<ActivityRecord>>,
    journal: Mutex<Vec<(String, BTreeMap<String, String>)>>,
    settlements: Mutex<Vec<(String, String, ApprovalDecision)>>,
    on_settle: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}
impl WorkspaceActivity for Records {
    fn record(&self, a: ActivityRecord) {
        self.activity.lock().unwrap().push(a);
    }
    fn settle(&self, workspace: &str, nonce: &str, decision: ApprovalDecision) -> Result<()> {
        self.settlements
            .lock()
            .unwrap()
            .push((workspace.into(), nonce.into(), decision));
        let hook = self.on_settle.lock().unwrap().clone();
        if let Some(hook) = hook {
            hook();
        }
        Ok(())
    }
}
impl RunJournal for Records {
    fn record(&self, _: &str, event: &str, fields: BTreeMap<String, String>) {
        self.journal.lock().unwrap().push((event.into(), fields));
    }
}
fn runtime(records: Arc<Records>) -> Arc<ComputerUseRuntime> {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../tests/.tmp")
        .join(format!("computer-use-activity-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&root).unwrap();
    let host = NativeHost::with_backend(move || {
        Ok(ComputerUseHost::new(
            Backend {
                effects: Arc::new(AtomicUsize::new(0)),
            },
            ComputerUseGrantStore::empty(root.join("rules.json")),
        )
        .with_control_port(NativeControl::new(uuid::Uuid::new_v4().to_string(), || {
            OwnedInputCleanup::Complete
        })))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Ok(false)),
        Collaborators {
            activity: Some(records.clone()),
            journal: Some(records),
        },
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    r
}
#[test]
fn stop_settles_the_native_workspace_activity_for_the_exact_session() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    r.attach_run_approver("run", Arc::new(Allow));
    let s = started_session(&r.request(begin()));
    r.stop_active_session();
    let records = records.activity.lock().unwrap();
    assert!(records.iter().any(|a| a.status == "stopped"
        && a.session_id.as_deref() == Some(&s.id)
        && a.workspace_id == "workspace"));
}
#[test]
fn end_run_settles_the_pending_activity_and_journals_do_not_contain_ax_or_pixels() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let request = std::thread::spawn(move || worker.request(begin()));
    let (question, _) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    r.end_run("run", StopReason::RunCancelled);
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert_eq!(
        *records.settlements.lock().unwrap(),
        vec![("workspace".into(), question.nonce, ApprovalDecision::Deny)]
    );
    let activity = records.activity.lock().unwrap();
    assert!(
        activity
            .iter()
            .any(|a| a.status == "stopped" && a.pending_decision.is_none())
    );
    let journal = format!("{:?}", records.journal.lock().unwrap());
    assert!(!journal.contains("cGl4ZWxz"));
    assert!(!journal.contains("private"));
}

#[test]
fn denying_application_access_settles_the_exact_question_once_and_closes_activity() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let request = std::thread::spawn(move || worker.request(begin()));
    let (question, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    assert_eq!(
        records
            .activity
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .pending_decision
            .as_ref()
            .unwrap()
            .nonce,
        question.nonce
    );
    assert!(answer.respond(ApprovalDecision::Deny));
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::TargetDenied);
    assert_eq!(
        *records.settlements.lock().unwrap(),
        vec![(
            "workspace".into(),
            question.nonce.clone(),
            ApprovalDecision::Deny
        )]
    );
    let activity = records.activity.lock().unwrap();
    let last = activity.last().unwrap();
    assert!(last.pending_decision.is_none());
    assert_ne!(last.status, "awaiting_approval");
    assert_eq!(last.failure, Some(ComputerUseErrorCode::TargetDenied));
    drop(activity);
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
    assert!(
        r.decide_app_access("workspace", &question.nonce, ApprovalDecision::AllowAlways)
            .is_err()
    );
    let snapshot = r.read_snapshot();
    assert_eq!(snapshot.authority.pending_approvals, 0);
    assert_eq!(snapshot.authority.pending_admissions, 0);
    assert!(snapshot.active_session.is_none());
    assert_eq!(r.status().unwrap()["rules"], serde_json::json!([]));
}

#[test]
fn cancelled_confirmation_closes_the_pending_decision_without_a_late_grant() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let request = std::thread::spawn(move || worker.request(begin()));
    let (question, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    answer.cancel();
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert_eq!(
        *records.settlements.lock().unwrap(),
        vec![("workspace".into(), question.nonce, ApprovalDecision::Deny)]
    );
    let activity = records.activity.lock().unwrap();
    assert!(activity.last().unwrap().pending_decision.is_none());
    assert_ne!(activity.last().unwrap().status, "awaiting_approval");
    drop(activity);
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
    assert_eq!(r.read_snapshot().authority.pending_approvals, 0);
    assert_eq!(r.status().unwrap()["rules"], serde_json::json!([]));
}

#[test]
fn denying_a_risky_action_settles_only_that_question_and_keeps_the_session_owner() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    r.attach_run_approver("run", Arc::new(Allow));
    let session = started_session(&r.request(begin()));
    let observed = r.request(envelope(
        "run",
        ComputerUseRequest::Observe {
            session_id: session.id.clone(),
            include_screenshot: true,
            include_accessibility: true,
        },
    ));
    let ComputerUseResponse::Observation { observation } = observed.response else {
        panic!("observation")
    };
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let id = session.id.clone();
    let request = std::thread::spawn(move || {
        worker.request(envelope(
            "run",
            ComputerUseRequest::Act {
                session_id: id,
                target_id: session.target.id,
                observation_id: observation.id,
                actions: vec![ComputerUseAction::Press {
                    keys: vec!["ctrl+enter".into()],
                }],
            },
        ))
    });
    let (question, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    assert!(question.risky_action.is_some());
    answer.respond(ApprovalDecision::Deny);
    assert_error(
        &request.join().unwrap(),
        ComputerUseErrorCode::ActionConfirmationRequired,
    );
    let settlements = records.settlements.lock().unwrap();
    assert_eq!(settlements.len(), 2);
    assert_eq!(
        settlements.last(),
        Some(&("workspace".into(), question.nonce, ApprovalDecision::Deny))
    );
    drop(settlements);
    let activity = records.activity.lock().unwrap();
    assert!(activity.last().unwrap().pending_decision.is_none());
    assert_ne!(activity.last().unwrap().status, "awaiting_approval");
    drop(activity);
    let snapshot = r.read_snapshot();
    assert_eq!(snapshot.active_session.unwrap().id, session.id);
    assert_eq!(snapshot.authority.pending_approvals, 0);
    assert_eq!(snapshot.authority.pending_admissions, 0);
}

#[test]
fn stop_reentering_deny_settlement_does_not_settle_or_remove_the_question_twice() {
    let records = Arc::new(Records::default());
    let r = runtime(records.clone());
    let weak = Arc::downgrade(&r);
    *records.on_settle.lock().unwrap() = Some(Arc::new(move || {
        weak.upgrade().unwrap().stop_active_session();
    }));
    let (asker, questions) = deferred_approver();
    r.attach_run_approver("run", asker);
    let worker = r.clone();
    let request = std::thread::spawn(move || worker.request(begin()));
    let (question, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    answer.respond(ApprovalDecision::Deny);
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert_eq!(
        *records.settlements.lock().unwrap(),
        vec![("workspace".into(), question.nonce, ApprovalDecision::Deny)]
    );
    let activity = records.activity.lock().unwrap();
    assert!(activity.last().unwrap().pending_decision.is_none());
    assert_eq!(activity.last().unwrap().status, "stopped");
    drop(activity);
    let snapshot = r.read_snapshot();
    assert_eq!(snapshot.authority.pending_approvals, 0);
    assert_eq!(snapshot.authority.pending_admissions, 0);
    assert!(snapshot.active_session.is_none());
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
}

#[test]
fn a_persisted_deny_cancels_a_pending_allow_question() {
    let f = fixture(true);
    let (asker, questions) = deferred_approver();
    f.runtime.attach_run_approver("run", asker);
    let worker = f.runtime.clone();
    let request = std::thread::spawn(move || worker.request(begin()));
    let (_, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    f.runtime.upsert_denied_rule("editor").unwrap();
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::Interrupted);
    let status = f.runtime.status().unwrap();
    assert_eq!(status["rules"].as_array().unwrap().len(), 1);
    assert_eq!(status["rules"][0]["decision"], "deny");
}

#[test]
fn remote_source_failure_refuses_native_admission() {
    let host = NativeHost::with_backend(|| {
        Ok(ComputerUseHost::new(
            UnavailableBackend,
            ComputerUseGrantStore::empty(std::path::PathBuf::new()),
        ))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| Err(error(ComputerUseErrorCode::Unavailable, "feed unreadable"))),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    assert_error(
        &r.request(envelope("run", ComputerUseRequest::Hello)),
        ComputerUseErrorCode::Unavailable,
    );
    assert!(!r.native_host().is_started());
}

#[test]
fn a_remote_switch_reader_panic_is_a_fail_closed_refusal() {
    let host = NativeHost::with_backend(|| {
        Ok(ComputerUseHost::new(
            UnavailableBackend,
            ComputerUseGrantStore::empty(std::path::PathBuf::new()),
        ))
    });
    let r = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(true)),
        Arc::new(|| panic!("remote switch unavailable")),
        Collaborators::default(),
    );
    r.bind_run_workspace("run", "workspace").unwrap();
    assert_error(
        &r.request(envelope("run", ComputerUseRequest::Hello)),
        ComputerUseErrorCode::Unavailable,
    );
    assert!(!r.native_host().is_started());
}
