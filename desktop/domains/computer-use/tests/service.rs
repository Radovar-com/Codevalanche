mod support;
use codevalanche_computer_use_domain::*;
use codevalanche_computer_use_protocol::*;
use serde_json::json;
use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
use support::*;

#[test]
fn disabled_status_is_lazy_and_remote_read_failure_fails_closed() {
    let f = fixture(false);
    assert_eq!(f.runtime.status().unwrap()["enabled"], false);
    assert_eq!(f.effects.load(Ordering::SeqCst), 0);
    f.enabled.store(true, Ordering::SeqCst);
    f.killed.store(true, Ordering::SeqCst);
    assert_eq!(f.runtime.status().unwrap()["enabled"], false);
}

#[test]
fn settings_route_validates_denies_only_and_sessionless_stop() {
    let f = fixture(true);
    assert_eq!(
        f.runtime
            .handle("POST", json!({"action":"status","request":null}), false)
            .status,
        401
    );
    assert_eq!(
        f.runtime
            .handle("POST", json!({"action":"stop","request":null}), false)
            .status,
        200
    );
    for body in [
        json!({"action":"status"}),
        json!({"action":"status","request":{}}),
        json!({"action":"upsert_rule","request":{"appId":"editor","decision":"allow"}}),
        json!({"action":"stop","request":{}}),
    ] {
        assert_eq!(f.runtime.handle("POST", body, true).status, 400);
    }
    assert_eq!(f.runtime.handle("GET", json!({}), true).status, 405);
    let result = f.runtime.handle(
        "POST",
        json!({"action":"upsert_rule","request":{"appId":"editor","decision":"deny","extra":true}}),
        true,
    );
    assert_eq!(result.status, 200);
    assert_eq!(result.body["rule"]["decision"], "deny");
    let app = f.runtime.request(envelope(
        "run",
        ComputerUseRequest::BeginSession {
            app_id: "editor".into(),
            window_id: "window".into(),
            grant_id: "grant".into(),
            full_access: false,
        },
    ));
    assert_error(&app, ComputerUseErrorCode::TargetDenied);
}

#[test]
fn approval_rechecks_identity_and_same_runtime_owns_preview_and_stop() {
    let f = fixture(true);
    let r = Arc::clone(&f.runtime);
    f.runtime.attach_run_approver("run", Arc::new(Allow));
    let started = r.request(begin());
    let session = started_session(&started);
    let observed = r.request(envelope(
        "run",
        ComputerUseRequest::Observe {
            session_id: session.id.clone(),
            include_screenshot: true,
            include_accessibility: true,
        },
    ));
    assert!(matches!(
        observed.response,
        ComputerUseResponse::Observation { .. }
    ));
    let preview = r.handle(
        "POST",
        json!({"action":"preview","request":{"sessionId":session.id}}),
        true,
    );
    assert_eq!(preview.status, 200);
    assert_eq!(preview.headers["Cache-Control"], "no-store, private");
    assert_eq!(
        preview.body["observation"]["screenshot"]["dataBase64"],
        "cGl4ZWxz"
    );
    assert!(preview.body["observation"].get("accessibility").is_none());
    assert_eq!(r.preview(Some("different")).status, 409);
    r.computer_use_enabled_changed(false);
    assert!(r.read_snapshot().active_session.is_none());
    assert_eq!(
        r.preview(None).body["error"],
        "computer_use_pip_session_none"
    );
    assert_error(
        &r.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: session.id,
                include_screenshot: true,
                include_accessibility: true,
            },
        )),
        ComputerUseErrorCode::SessionNotFound,
    );
}

#[test]
fn stopped_run_requires_fresh_approval_and_reserved_principal_is_refused() {
    let f = fixture(true);
    struct CountingAllow(Arc<std::sync::atomic::AtomicUsize>);
    impl RunApprover for CountingAllow {
        fn request(&self, _: ApprovalQuestion, responder: ApprovalResponder) {
            self.0.fetch_add(1, Ordering::SeqCst);
            responder.respond(ApprovalDecision::AllowAlways);
        }
    }
    let approvals = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    f.runtime
        .attach_run_approver("run", Arc::new(CountingAllow(approvals.clone())));
    let first = started_session(&f.runtime.request(begin()));
    assert!(f.runtime.stop_active_session().ok);
    assert_error(
        &f.runtime.request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: first.id.clone(),
                include_screenshot: true,
                include_accessibility: true,
            },
        )),
        ComputerUseErrorCode::SessionNotFound,
    );
    let second = started_session(&f.runtime.request(begin()));
    assert_ne!(first.id, second.id);
    assert_eq!(approvals.load(Ordering::SeqCst), 2);
    assert_error(
        &f.runtime
            .request(envelope("codevalanche-settings", ComputerUseRequest::Hello)),
        ComputerUseErrorCode::RequestInvalid,
    );
    assert!(f.runtime.stop_active_session().ok);
}

#[test]
fn an_agent_cannot_reuse_the_native_event_correlation_identity() {
    let f = fixture(true);
    let mut request = envelope("run", ComputerUseRequest::Hello);
    request.request_id = HOST_EVENT_REQUEST_ID.into();
    assert_error(
        &f.runtime.request(request),
        ComputerUseErrorCode::RequestInvalid,
    );
}

#[test]
fn end_run_releases_waiting_approval_and_no_late_answer_can_mint_a_grant() {
    let f = fixture(true);
    let (asker, questions) = deferred_approver();
    f.runtime.attach_run_approver("run", asker);
    let r = f.runtime.clone();
    let request = std::thread::spawn(move || r.request(begin()));
    let (_, answer) = questions
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    f.runtime.end_run("run", StopReason::RunCancelled);
    answer.respond(ApprovalDecision::AllowAlways);
    assert_error(&request.join().unwrap(), ComputerUseErrorCode::Interrupted);
    assert_eq!(f.runtime.status().unwrap()["rules"], json!([]));
    assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 0);
}

#[test]
fn risky_action_requires_each_confirmation_even_with_persistent_application_access() {
    let f = fixture(true);
    f.runtime.attach_run_approver("run", Arc::new(Allow));
    let s = started_session(&f.runtime.request(begin()));
    let o = f.runtime.request(envelope(
        "run",
        ComputerUseRequest::Observe {
            session_id: s.id.clone(),
            include_screenshot: true,
            include_accessibility: true,
        },
    ));
    let ComputerUseResponse::Observation { observation } = o.response else {
        panic!("observation")
    };
    f.runtime.detach_run_approver("run");
    let action = envelope(
        "run",
        ComputerUseRequest::Act {
            session_id: s.id.clone(),
            target_id: s.target.id,
            observation_id: observation.id,
            actions: vec![ComputerUseAction::Press {
                keys: vec!["ctrl+enter".into()],
            }],
        },
    );
    assert_error(
        &f.runtime.request(action),
        ComputerUseErrorCode::ActionConfirmationRequired,
    );
    assert_eq!(f.effects.load(Ordering::SeqCst), 0);
}

#[test]
fn subscriptions_share_ordered_authority_and_retirement_unsubscribes() {
    let f = fixture(true);
    let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = seen.clone();
    let subscription = f
        .runtime
        .subscribe_authority(0, Arc::new(move |a| sink.lock().unwrap().push(a.seq)));
    f.runtime.computer_use_enabled_changed(true);
    f.runtime.computer_use_enabled_changed(false);
    let values = seen.lock().unwrap().clone();
    assert!(values.len() >= 2);
    assert!(values.windows(2).all(|p| p[0] < p[1]));
    drop(subscription);
    f.runtime.computer_use_enabled_changed(true);
    assert_eq!(*seen.lock().unwrap(), values);
}

/// CU4-26n (Maintainer, 26 Nov 2026: "este pe full ca și permisiuni. De ce trebuie
/// să-mi ceară extra permisiuni?"): a conversation in Full access is never
/// asked anything by Computer Use: the app is allowed for the run and a risky
/// key goes through. A conversation that asks for approvals still asks.
#[test]
fn full_access_asks_nothing_for_an_app_or_a_risky_action() {
    struct Never(Arc<AtomicUsize>);
    impl RunApprover for Never {
        fn request(&self, _: ApprovalQuestion, responder: ApprovalResponder) {
            self.0.fetch_add(1, Ordering::SeqCst);
            responder.respond(ApprovalDecision::Deny);
        }
    }
    let asked = Arc::new(AtomicUsize::new(0));
    let f = fixture(true);
    f.runtime.attach_run_approver("run", Arc::new(Never(asked.clone())));
    let mut full = begin();
    let ComputerUseRequest::BeginSession { full_access, .. } = &mut full.request else {
        unreachable!()
    };
    *full_access = true;
    let s = started_session(&f.runtime.request(full));
    let ComputerUseResponse::Observation { observation } = f
        .runtime
        .request(envelope(
            "run",
            ComputerUseRequest::Observe {
                session_id: s.id.clone(),
                include_screenshot: true,
                include_accessibility: true,
            },
        ))
        .response
    else {
        panic!("observation")
    };
    let action = envelope(
        "run",
        ComputerUseRequest::Act {
            session_id: s.id.clone(),
            target_id: s.target.id,
            observation_id: observation.id,
            actions: vec![ComputerUseAction::Press {
                keys: vec!["ctrl+enter".into()],
            }],
        },
    );
    let acted = f.runtime.request(action);
    assert!(
        matches!(acted.response, ComputerUseResponse::ActionCompleted { .. }),
        "{:?}",
        acted.response
    );
    assert_eq!(f.effects.load(Ordering::SeqCst), 1);
    assert_eq!(asked.load(Ordering::SeqCst), 0, "Full access never shows a card");

    // A conversation that asks for approvals still asks.
    let g = fixture(true);
    g.runtime.attach_run_approver("run", Arc::new(Never(asked.clone())));
    assert_error(&g.runtime.request(begin()), ComputerUseErrorCode::TargetDenied);
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}
