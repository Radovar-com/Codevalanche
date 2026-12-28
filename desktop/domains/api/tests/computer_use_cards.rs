//! What the project's card shows and what its Stop reaches: only the work of
//! that project, closed when nothing is left, and still offering Stop for as
//! long as a session is open.
mod computer_use_support;
use computer_use_support::*;

type Call = std::thread::JoinHandle<ResponseEnvelope>;
fn send(f: &Fixture, request: RequestEnvelope) -> Call {
    let runtime = f.runtime.clone();
    std::thread::spawn(move || runtime.request(request))
}
/// The same, for a caller that gives up when `given_up` is set.
fn send_until(f: &Fixture, request: RequestEnvelope, given_up: &Arc<AtomicBool>) -> Call {
    let (runtime, given_up) = (f.runtime.clone(), given_up.clone());
    std::thread::spawn(move || runtime.request_cancellable(request, &|| given_up.load(Ordering::SeqCst)))
}
fn last(f: &Fixture) -> ActivityRecord {
    f.records.activity.lock().unwrap().last().unwrap().clone()
}
fn no_session(f: &Fixture) -> bool {
    f.runtime.read_snapshot().active_session.is_none()
}
fn message(answer: &ResponseEnvelope) -> String {
    match &answer.response {
        ComputerUseResponse::Error { error } => error.message.clone(),
        other => panic!("expected a refusal, got {other:?}"),
    }
}
/// The application is always allowed for "run" and nothing is open.
fn allowed() -> Fixture {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let first = session(f.runtime.request(begin("run")));
    let stop = ComputerUseRequest::StopSession { session_id: first.id, reason: StopReason::AgentRequested };
    assert!(matches!(f.runtime.request(envelope("run", stop)).response, ComputerUseResponse::SessionStopped { .. }));
    f
}
/// Sets the flag as soon as the person's answer is written down.
fn give_up_after_the_answer(f: &Fixture) -> Arc<AtomicBool> {
    let given_up = Arc::new(AtomicBool::new(false));
    let flag = given_up.clone();
    *f.records.on_settle.lock().unwrap() = Some(Box::new(move || flag.store(true, Ordering::SeqCst)));
    given_up
}

#[test]
fn a_refused_start_in_one_project_never_names_the_session_of_another() {
    let f = allowed();
    let live = session(f.runtime.request(begin("run")));
    f.runtime.bind_run_workspace("elsewhere", "other-workspace").unwrap();
    assert_eq!(code(&f.runtime.request(begin("elsewhere"))), ComputerUseErrorCode::SessionBusy);
    let shown = last(&f);
    assert_eq!((shown.workspace_id.as_str(), shown.run_id.as_str()), ("other-workspace", "elsewhere"));
    assert_eq!(shown.session_id, None);
    assert_eq!(shown.status, "failed");
    // A second conversation of the same project shares the card of the work.
    f.runtime.bind_run_workspace("second", "workspace").unwrap();
    assert_eq!(code(&f.runtime.request(begin("second"))), ComputerUseErrorCode::SessionBusy);
    let shown = last(&f);
    assert_eq!((shown.session_id, shown.status.as_str()), (Some(live.id), "observing"));
}

#[test]
fn a_call_given_up_as_the_session_starts_leaves_no_session() {
    let f = allowed();
    let given_up = Arc::new(AtomicBool::new(false));
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send_until(&f, begin("run"), &given_up);
    reached.recv_timeout(WAIT).unwrap();
    given_up.store(true, Ordering::SeqCst);
    go_on.send(()).unwrap();
    assert_eq!(message(&call.join().unwrap()), "computer_use_confirmation_cancelled");
    assert!(no_session(&f));
    assert_eq!(last(&f).status, "stopped");
    assert_eq!(f.runtime.read_snapshot().authority.applied_state, AppliedState::Stopped);
    // Only that call ended: the computer is free and the person is not asked again.
    session(f.runtime.request(begin("run")));
}

#[test]
fn a_given_up_start_whose_stop_is_not_confirmed_reads_as_unknown() {
    let f = allowed();
    let given_up = Arc::new(AtomicBool::new(false));
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send_until(&f, begin("run"), &given_up);
    reached.recv_timeout(WAIT).unwrap();
    given_up.store(true, Ordering::SeqCst);
    f.script.cleanup_pending.store(true, Ordering::SeqCst);
    go_on.send(()).unwrap();
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    let authority = f.runtime.read_snapshot().authority;
    assert_eq!(authority.applied_state, AppliedState::Unknown);
    assert!(authority.stop_error.is_some());
}

#[test]
fn a_call_given_up_before_the_question_asks_nothing() {
    let f = fixture();
    let questions = person(&f.runtime);
    let given_up = Arc::new(AtomicBool::new(false));
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send_until(&f, begin("run"), &given_up);
    reached.recv_timeout(WAIT).unwrap();
    given_up.store(true, Ordering::SeqCst);
    go_on.send(()).unwrap();
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(questions.try_recv().is_err());
    assert!(!f.records.activity.lock().unwrap().iter().any(|a| a.pending_decision.is_some()));
}

#[test]
fn a_no_with_nothing_open_reads_as_stopped_and_stop_answers_stopped() {
    let f = fixture();
    let questions = person(&f.runtime);
    let call = send(&f, begin("run"));
    questions.recv_timeout(WAIT).unwrap().1.respond(ApprovalDecision::Deny);
    let answer = call.join().unwrap();
    assert_eq!(code(&answer), ComputerUseErrorCode::TargetDenied);
    // The agent is told that nothing happened.
    assert!(message(&answer).contains("Nothing was clicked or typed"), "{answer:?}");
    let shown = last(&f);
    assert_eq!((shown.status.as_str(), shown.failure), ("stopped", Some(ComputerUseErrorCode::TargetDenied)));
    assert_eq!(shown.app_display_name.as_deref(), Some("Test Editor"));
    // Stop on a card left behind says it is stopped, only for a run of that project.
    let stopped = f.runtime.stop_workspace_session("workspace", "pending-run").unwrap();
    assert!(stopped.ok && stopped.active_session_id.is_none());
    f.runtime.bind_run_workspace("elsewhere", "other-workspace").unwrap();
    for (workspace, name) in [("other-workspace", "pending-run"), ("workspace", "pending-elsewhere"), ("workspace", "pending-nobody"), ("workspace", "gone")] {
        assert!(f.runtime.stop_workspace_session(workspace, name).is_err(), "{workspace} {name}");
    }
}

#[test]
fn a_no_or_a_given_up_risky_question_keeps_stop_for_the_open_session() {
    for answered in [false, true] {
        let f = fixture();
        let action = risky_action(&f);
        let live = f.runtime.read_snapshot().active_session.unwrap();
        let questions = person(&f.runtime);
        let given_up = Arc::new(AtomicBool::new(false));
        let call = send_until(&f, action, &given_up);
        let (_, answer) = questions.recv_timeout(WAIT).unwrap();
        if answered {
            answer.respond(ApprovalDecision::Deny);
        } else {
            given_up.store(true, Ordering::SeqCst);
        }
        let refused = call.join().unwrap();
        assert_eq!(message(&refused).contains("Nothing was clicked or typed"), answered, "{refused:?}");
        let shown = last(&f);
        assert_eq!((shown.session_id.as_deref(), shown.status.as_str()), (Some(live.id.as_str()), "observing"), "answered={answered}");
        assert_eq!(f.script.effects.load(Ordering::SeqCst), 0);
        assert!(f.runtime.stop_workspace_session("workspace", &live.id).unwrap().ok);
        assert!(no_session(&f));
        assert_eq!(last(&f).status, "stopped");
    }
}

#[test]
fn an_action_that_fails_keeps_stop_for_the_open_session() {
    let f = fixture();
    let action = risky_action(&f);
    let ComputerUseRequest::Act { session_id, target_id, .. } = action.request else { unreachable!() };
    let actions = vec![ComputerUseAction::Click { x: 1., y: 1., button: MouseButton::Left, count: 1 }];
    let stale = ComputerUseRequest::Act { session_id: session_id.clone(), target_id, observation_id: "old".into(), actions };
    code(&f.runtime.request(envelope("run", stale)));
    assert_eq!(f.runtime.read_snapshot().active_session.unwrap().id, session_id);
    let shown = last(&f);
    assert_eq!((shown.session_id, shown.status.as_str()), (Some(session_id), "observing"));
    assert!(shown.failure.is_some());
}

#[test]
fn a_rule_change_with_no_known_outcome_closes_every_question() {
    let f = fixture();
    let questions = person(&f.runtime);
    let call = send(&f, begin("run"));
    let (_, answer) = questions.recv_timeout(WAIT).unwrap();
    // The rule file can no longer be replaced.
    let file = f.folder.path().join("rules.json");
    let _ = std::fs::remove_file(&file);
    std::fs::create_dir_all(file.join("in-the-way")).unwrap();
    assert!(f.runtime.upsert_denied_rule("other").is_err());
    let open = f.runtime.read_snapshot().authority.pending_approvals;
    let late = answer.respond(ApprovalDecision::AllowAlways);
    let refused = call.join().unwrap();
    assert_eq!(open, 0);
    assert!(!late, "a late Yes was taken");
    assert_eq!(code(&refused), ComputerUseErrorCode::Interrupted);
    assert_eq!(last(&f).status, "stopped");
    assert!(no_session(&f));
}

#[test]
fn a_yes_with_no_session_after_it_closes_the_card() {
    // The caller gives up right after the Yes.
    let f = fixture();
    let questions = person(&f.runtime);
    let given_up = give_up_after_the_answer(&f);
    let call = send_until(&f, begin("run"), &given_up);
    questions.recv_timeout(WAIT).unwrap().1.respond(ApprovalDecision::AllowOnce);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(no_session(&f));
    let shown = last(&f);
    assert_eq!((shown.workspace_id.as_str(), shown.status.as_str()), ("workspace", "stopped"));

    // The start after the Yes never answers.
    let f = fixture_answering_within(Some(Duration::from_millis(400)));
    let questions = person(&f.runtime);
    let (reached, go_on) = mpsc::channel();
    let script = f.script.clone();
    *f.records.on_settle.lock().unwrap() = Some(Box::new(move || reached.send(hold(&script.hold_windows)).unwrap()));
    let call = send(&f, begin("run"));
    questions.recv_timeout(WAIT).unwrap().1.respond(ApprovalDecision::AllowOnce);
    let (_entered, release) = go_on.recv_timeout(WAIT).unwrap();
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Unavailable);
    assert_eq!(last(&f).status, "stopped");
    let _ = release.send(());
}

#[test]
fn stop_reaches_a_start_that_follows_a_yes() {
    let f = fixture();
    let questions = person(&f.runtime);
    let (reached, held) = mpsc::channel();
    let script = f.script.clone();
    *f.records.on_settle.lock().unwrap() = Some(Box::new(move || reached.send(hold(&script.hold_windows)).unwrap()));
    let call = send(&f, begin("run"));
    questions.recv_timeout(WAIT).unwrap().1.respond(ApprovalDecision::AllowOnce);
    let (entered, release) = held.recv_timeout(WAIT).unwrap();
    entered.recv_timeout(WAIT).unwrap();
    // The card still carries the name of the question.
    let stopped = f.runtime.stop_workspace_session("workspace", "pending-run");
    release.send(()).unwrap();
    let answer = call.join().unwrap();
    assert!(stopped.is_ok(), "{stopped:?}");
    assert_eq!(code(&answer), ComputerUseErrorCode::Interrupted);
    assert!(no_session(&f));
    assert_eq!(last(&f).status, "stopped");
}
