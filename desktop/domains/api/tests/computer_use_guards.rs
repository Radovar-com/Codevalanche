//! Guards of the Computer Use runtime that the person relies on after they
//! answered or stopped: the answer is checked again, a changed application is
//! refused, and nothing starts while a stop is not confirmed. The runtime is
//! the real one; only the operating system is scripted.
mod computer_use_support;
use computer_use_support::*;

#[test]
fn a_yes_to_a_risky_action_is_checked_again_before_anything_is_pressed() {
    // The same question answered with nothing changed: the action runs.
    let f = fixture();
    let action = risky_action(&f);
    let questions = person(&f.runtime);
    let runtime = f.runtime.clone();
    let call = std::thread::spawn(move || runtime.request(action));
    let (question, answer) = questions.recv_timeout(WAIT).unwrap();
    assert_eq!(question.risky_action.unwrap().category, "send");
    assert!(answer.respond(ApprovalDecision::AllowOnce));
    assert!(matches!(call.join().unwrap().response, ComputerUseResponse::ActionCompleted { .. }));
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 1);

    // Switched off, or the run over, between the question and the Yes.
    for ended in [false, true] {
        let f = fixture();
        let action = risky_action(&f);
        let questions = person(&f.runtime);
        let runtime = f.runtime.clone();
        let call = std::thread::spawn(move || runtime.request(action));
        let (_, answer) = questions.recv_timeout(WAIT).unwrap();
        if ended {
            f.runtime.end_run("run", StopReason::RunCancelled);
        } else {
            f.enabled.store(false, Ordering::SeqCst);
        }
        answer.respond(ApprovalDecision::AllowOnce);
        assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted, "ended={ended}");
        assert_eq!(f.script.effects.load(Ordering::SeqCst), 0, "ended={ended}");
        assert!(f.runtime.read_snapshot().active_session.is_none(), "ended={ended}");
    }
}

#[test]
fn a_yes_does_not_cover_an_application_that_changed_while_the_question_was_open() {
    let f = fixture();
    let questions = person(&f.runtime);
    let runtime = f.runtime.clone();
    let call = std::thread::spawn(move || runtime.request(begin("run")));
    let (_, answer) = questions.recv_timeout(WAIT).unwrap();
    f.script.other_identity.store(true, Ordering::SeqCst);
    assert!(answer.respond(ApprovalDecision::AllowAlways));
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::TargetChanged);
    assert!(f.runtime.read_snapshot().active_session.is_none());
    assert_eq!(f.runtime.status().unwrap()["rules"], serde_json::json!([]));
}

#[test]
fn nothing_starts_while_a_stop_is_not_confirmed() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    session(f.runtime.request(begin("run")));
    f.script.cleanup_pending.store(true, Ordering::SeqCst);
    assert!(!f.runtime.stop_active_session().ok);
    assert!(matches!(
        f.runtime.read_snapshot().authority.applied_state,
        AppliedState::Unknown | AppliedState::Stopping
    ));
    for request in [
        begin("run"),
        envelope("run", ComputerUseRequest::LaunchApp { app_id: "editor".into() }),
        envelope("run", ComputerUseRequest::OpenApp { name: "Editor".into() }),
    ] {
        let ComputerUseResponse::Error { error } = f.runtime.request(request.clone()).response else {
            panic!("ran while the stop was unconfirmed: {request:?}")
        };
        assert_eq!(error.message, "computer_use_stop_unconfirmed", "{request:?}");
    }
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 0);
}

#[test]
fn a_session_that_starts_after_its_run_was_retired_is_stopped() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    // A lasting grant, so the next session starts without a question.
    let first = session(f.runtime.request(begin("run")));
    let stop = ComputerUseRequest::StopSession { session_id: first.id, reason: StopReason::AgentRequested };
    assert!(matches!(f.runtime.request(envelope("run", stop)).response, ComputerUseResponse::SessionStopped { .. }));
    let (entries, release) = hold(&f.script.hold_windows);
    let runtime = f.runtime.clone();
    let call = std::thread::spawn(move || runtime.request(begin("run")));
    entries.recv_timeout(WAIT).unwrap();
    // The run moves to another project while the window is being listed.
    f.runtime.bind_run_workspace("run", "other-workspace").unwrap();
    release.send(()).unwrap();
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(f.runtime.read_snapshot().active_session.is_none());
    // The host holds one session at a time: a new one starts only if the late one was stopped.
    f.runtime.attach_run_approver("run", Arc::new(Always));
    session(f.runtime.request(begin("run")));
}

#[test]
fn a_stop_is_sent_with_a_two_second_deadline() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    session(f.runtime.request(begin("run")));
    let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let before = now();
    assert!(f.runtime.stop_active_session().ok);
    let after = now();
    let port = f.runtime.native_host().control().unwrap();
    let receipt = port.receipt(1).unwrap();
    // The host answers a repeated request only when it is the very same one.
    let sent_with = |deadline: u64| {
        port.control(ControlRequest {
            control_seq: receipt.control_seq,
            scope: receipt.scope.clone(),
            authority_epoch: receipt.authority_epoch,
            reason: receipt.reason,
            deadline,
        })
        .is_ok()
    };
    assert!((before + 2_000..=after + 2_000).any(sent_with));
}
