//! What a stop, a switch-off, a withdrawn rule or an ended run does to work
//! that is already under way: nothing starts late, nothing comes back, and a
//! stop that is not confirmed never reads as confirmed.
mod computer_use_support;
use computer_use_support::*;

type Call = std::thread::JoinHandle<ResponseEnvelope>;
fn send(runtime: &Arc<ComputerUseRuntime>, request: RequestEnvelope) -> Call {
    let runtime = runtime.clone();
    std::thread::spawn(move || runtime.request(request))
}
fn launch(run: &str) -> RequestEnvelope {
    envelope(run, ComputerUseRequest::LaunchApp { app_id: "editor".into() })
}
fn observe(session: &ComputerUseSession) -> RequestEnvelope {
    let request = ComputerUseRequest::Observe {
        session_id: session.id.clone(),
        include_screenshot: true,
        include_accessibility: true,
    };
    envelope("run", request)
}
fn act(session: &ComputerUseSession, observation: &str, action: ComputerUseAction) -> RequestEnvelope {
    let request = ComputerUseRequest::Act {
        session_id: session.id.clone(),
        target_id: session.target.id.clone(),
        observation_id: observation.into(),
        actions: vec![action],
    };
    envelope("run", request)
}
fn agent_stop(f: &Fixture, session: &ComputerUseSession) {
    let stop = ComputerUseRequest::StopSession { session_id: session.id.clone(), reason: StopReason::AgentRequested };
    let answer = f.runtime.request(envelope("run", stop)).response;
    assert!(matches!(answer, ComputerUseResponse::SessionStopped { .. }), "{answer:?}");
}
/// A run whose application is always allowed, with no session open.
fn allowed() -> Fixture {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let first = session(f.runtime.request(begin("run")));
    agent_stop(&f, &first);
    f
}
fn state(f: &Fixture) -> AppliedState {
    f.runtime.read_snapshot().authority.applied_state
}
fn no_session(f: &Fixture) -> bool {
    f.runtime.read_snapshot().active_session.is_none()
}
fn rules(f: &Fixture) -> Vec<serde_json::Value> {
    f.runtime.status().unwrap()["rules"].as_array().unwrap().clone()
}
fn last_status(f: &Fixture) -> String {
    f.records.activity.lock().unwrap().last().unwrap().status.clone()
}
fn is_error(answer: &ResponseEnvelope) -> bool {
    matches!(answer.response, ComputerUseResponse::Error { .. })
}
/// The runtime confirms a stop from its own thread; this waits for it to say so.
fn until(f: &Fixture, wanted: AppliedState) {
    let (sender, seen) = mpsc::channel();
    let _subscription = f.runtime.subscribe_authority(
        0,
        Arc::new(move |a| {
            let _ = sender.send(a.applied_state);
        }),
    );
    while seen.recv_timeout(WAIT).unwrap_or_else(|_| panic!("never became {wanted:?}")) != wanted {}
}

/// The next start after a stop puts a question to the person. The runtime may
/// still be closing the old session, and then the start is refused, never run:
/// the agent asks again, and so does this.
fn asked_again(f: &Fixture, questions: &mpsc::Receiver<(ApprovalQuestion, ApprovalResponder)>) -> (Call, ApprovalResponder) {
    for _ in 0..100 {
        let call = send(&f.runtime, begin("run"));
        while !call.is_finished() {
            if let Ok((_, answer)) = questions.recv_timeout(Duration::from_millis(20)) {
                return (call, answer);
            }
        }
        assert!(is_error(&call.join().unwrap()), "started without a question");
    }
    panic!("the person was never asked again")
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Way {
    Nothing,
    EndRun,
    Release,
    Rebind,
    Again,
    Stop,
    ProjectStop,
    SwitchOff,
    OffThenOn,
    Escape,
}
fn withdraw(f: &Fixture, way: Way) {
    match way {
        Way::Nothing => {}
        Way::EndRun => f.runtime.end_run("run", StopReason::RunCancelled),
        Way::Release => f.runtime.release_run_workspace("run"),
        Way::Rebind => drop(f.runtime.bind_run_workspace("run", "other-workspace").unwrap()),
        Way::Again => {
            f.runtime.release_run_workspace("run");
            f.runtime.bind_run_workspace("run", "workspace").unwrap();
        }
        Way::Stop => drop(f.runtime.stop_active_session()),
        Way::ProjectStop => drop(f.runtime.stop_workspace_session("workspace", "pending-run").unwrap()),
        Way::SwitchOff => f.runtime.computer_use_enabled_changed(false),
        Way::OffThenOn => {
            f.runtime.computer_use_enabled_changed(false);
            f.runtime.computer_use_enabled_changed(true);
        }
        Way::Escape => {
            f.runtime.native_host().control().unwrap().latch_physical_escape();
            // Esc is noticed by the runtime's own thread.
            until_not_starting(f);
        }
    }
}
fn until_not_starting(f: &Fixture) {
    let (sender, seen) = mpsc::channel();
    let _subscription = f.runtime.subscribe_authority(
        0,
        Arc::new(move |a| {
            let _ = sender.send(a.applied_state);
        }),
    );
    while seen.recv_timeout(WAIT).expect("Esc was never noticed") == AppliedState::Starting {}
}

#[test]
fn a_request_withdrawn_while_the_switch_is_read_reaches_nothing() {
    for way in [Way::Nothing, Way::EndRun, Way::Release, Way::Rebind, Way::Again, Way::Stop, Way::SwitchOff] {
        for request in [begin("run"), launch("run")] {
            let f = allowed();
            let launches = matches!(request.request, ComputerUseRequest::LaunchApp { .. });
            let (reached, go_on) = hold(&f.script.hold_setting);
            let call = send(&f.runtime, request);
            reached.recv_timeout(WAIT).unwrap();
            withdraw(&f, way);
            // The read answers "on", as it was before the wait.
            go_on.send(()).unwrap();
            let answer = call.join().unwrap();
            if way == Way::Nothing {
                assert!(!is_error(&answer), "{answer:?}");
                assert_eq!(f.script.effects.load(Ordering::SeqCst), usize::from(launches));
            } else {
                assert_eq!(code(&answer), ComputerUseErrorCode::Interrupted, "{way:?}");
                assert_eq!(f.script.effects.load(Ordering::SeqCst), 0, "{way:?}");
                assert!(no_session(&f), "{way:?}");
            }
        }
    }
}

#[test]
fn a_run_that_ended_or_was_stopped_cannot_open_an_application() {
    for way in [Way::EndRun, Way::Stop] {
        let f = allowed();
        withdraw(&f, way);
        assert_eq!(code(&f.runtime.request(launch("run"))), ComputerUseErrorCode::Interrupted, "{way:?}");
        assert_eq!(f.script.effects.load(Ordering::SeqCst), 0, "{way:?}");
    }
}

#[test]
fn a_session_answered_after_it_was_withdrawn_is_never_shown() {
    for way in [Way::Rebind, Way::Stop, Way::OffThenOn, Way::Escape] {
        let f = allowed();
        let (reached, go_on) = hold(&f.script.hold_windows);
        let call = send(&f.runtime, begin("run"));
        reached.recv_timeout(WAIT).unwrap();
        withdraw(&f, way);
        assert_ne!(state(&f), AppliedState::Active, "{way:?}");
        go_on.send(()).unwrap();
        assert!(is_error(&call.join().unwrap()), "{way:?}");
        assert!(no_session(&f), "{way:?}");
        until(&f, AppliedState::Stopped);
    }
}

#[test]
fn a_late_session_whose_stop_is_not_confirmed_leaves_the_outcome_unknown() {
    let f = allowed();
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send(&f.runtime, begin("run"));
    reached.recv_timeout(WAIT).unwrap();
    withdraw(&f, Way::Rebind);
    f.script.cleanup_pending.store(true, Ordering::SeqCst);
    go_on.send(()).unwrap();
    assert!(is_error(&call.join().unwrap()));
    assert!(no_session(&f));
    let authority = f.runtime.read_snapshot().authority;
    assert_eq!(authority.applied_state, AppliedState::Unknown);
    assert!(authority.stop_error.is_some());
}

#[test]
fn a_session_being_started_reads_as_starting_everywhere() {
    let f = allowed();
    let told = Arc::new(Mutex::new(None));
    let sink = told.clone();
    let _subscription = f.runtime.subscribe_authority(0, Arc::new(move |a| *sink.lock().unwrap() = Some(a)));
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send(&f.runtime, begin("run"));
    reached.recv_timeout(WAIT).unwrap();
    let authority = f.runtime.read_snapshot().authority;
    assert_eq!(authority.applied_state, AppliedState::Starting);
    assert_eq!(authority.in_flight_effects, 1);
    let told = told.lock().unwrap().clone().unwrap();
    assert_eq!(serde_json::to_value(told).unwrap(), serde_json::to_value(&authority).unwrap());
    assert!(f.runtime.read_snapshot().active_session.is_none());
    go_on.send(()).unwrap();
    session(call.join().unwrap());
}

#[test]
fn a_stop_pressed_as_the_session_starts_keeps_the_request_from_the_computer() {
    let f = allowed();
    let weak = Arc::downgrade(&f.runtime);
    let stopped = Arc::new(AtomicBool::new(false));
    let once = stopped.clone();
    let _subscription = f.runtime.subscribe_authority(
        f.runtime.read_snapshot().authority.seq,
        Arc::new(move |a| {
            if a.applied_state == AppliedState::Starting && !once.swap(true, Ordering::SeqCst) {
                weak.upgrade().unwrap().stop_active_session();
            }
        }),
    );
    assert!(is_error(&f.runtime.request(begin("run"))));
    assert!(stopped.load(Ordering::SeqCst));
    assert!(no_session(&f));
    assert!(is_error(&f.runtime.request(launch("run"))));
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 0);
}

#[test]
fn a_run_registered_again_while_the_old_one_ends_keeps_working() {
    let f = allowed();
    let weak = Arc::downgrade(&f.runtime);
    let again = Arc::new(AtomicBool::new(false));
    let once = again.clone();
    let subscription = f.runtime.subscribe_authority(
        f.runtime.read_snapshot().authority.seq,
        Arc::new(move |_| {
            if !once.swap(true, Ordering::SeqCst) {
                weak.upgrade().unwrap().bind_run_workspace("run", "new-workspace").unwrap();
            }
        }),
    );
    // The subscription itself announced the state once; the next one is the end.
    again.store(false, Ordering::SeqCst);
    f.runtime.end_run("run", StopReason::RunCancelled);
    drop(subscription);
    assert!(again.load(Ordering::SeqCst));
    let answer = f.runtime.request(launch("run"));
    assert!(!is_error(&answer), "{answer:?}");
}

#[test]
fn a_broken_reader_of_the_state_never_blocks_the_others() {
    let f = fixture();
    let _broken = f.runtime.subscribe_authority(0, Arc::new(|_| panic!("the panel is gone")));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let sink = seen.clone();
    let from = f.runtime.read_snapshot().authority.seq + 2;
    let subscription = f.runtime.subscribe_authority(from, Arc::new(move |a| sink.lock().unwrap().push(a.seq)));
    for on in [false, true, false] {
        f.runtime.computer_use_enabled_changed(on);
    }
    let values = seen.lock().unwrap().clone();
    assert!(!values.is_empty());
    assert!(values.iter().all(|seq| *seq > from), "{values:?} after {from}");
    drop(subscription);
    f.runtime.computer_use_enabled_changed(true);
    assert_eq!(*seen.lock().unwrap(), values);
}

#[test]
fn a_start_that_never_answered_cannot_come_back_later() {
    let f = fixture_answering_within(Some(Duration::from_millis(400)));
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let first = session(f.runtime.request(begin("run")));
    agent_stop(&f, &first);
    let (reached, go_on) = hold(&f.script.hold_windows);
    let call = send(&f.runtime, begin("run"));
    reached.recv_timeout(WAIT).unwrap();
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Unavailable);
    // The computer was closed to the lost request before it answered.
    assert!(f.runtime.native_host().control().unwrap().snapshot().admission_closed);
    go_on.send(()).unwrap();
    assert!(is_error(&f.runtime.request(launch("run"))));
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 0);
    assert!(no_session(&f));
}

#[test]
fn switching_off_without_a_confirmed_stop_still_shows_the_live_session() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    f.script.cleanup_pending.store(true, Ordering::SeqCst);
    f.enabled.store(false, Ordering::SeqCst);
    let status = f.runtime.status().unwrap();
    assert_eq!(status["enabled"], false);
    assert_eq!(status["activeSession"]["id"], live.id);
    assert_eq!(status["authority"]["appliedState"], "unknown");
    let stop = f.runtime.stop_active_session();
    assert!(!stop.ok);
    assert_eq!(stop.active_session_id, Some(live.id));
}

#[test]
fn a_stop_confirmed_later_ends_by_itself_and_the_task_asks_again() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    session(f.runtime.request(begin("run")));
    f.script.cleanup_pending.store(true, Ordering::SeqCst);
    assert!(!f.runtime.stop_active_session().ok);
    f.script.cleanup_pending.store(false, Ordering::SeqCst);
    until(&f, AppliedState::Stopped);
    assert!(no_session(&f));
    assert_eq!(f.runtime.read_snapshot().authority.stop_error, None);
    let questions = person(&f.runtime);
    let (call, answer) = asked_again(&f, &questions);
    answer.respond(ApprovalDecision::AllowOnce);
    session(call.join().unwrap());
}

#[test]
fn escape_ends_the_session_on_screen_and_the_task_asks_again() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    let questions = person(&f.runtime);
    f.runtime.native_host().control().unwrap().latch_physical_escape();
    until(&f, AppliedState::Stopped);
    assert!(no_session(&f));
    assert_eq!(last_status(&f), "stopped");
    assert_eq!(code(&f.runtime.request(observe(&live))), ComputerUseErrorCode::SessionNotFound);
    // Esc withdrew even an Always allow.
    let (call, answer) = asked_again(&f, &questions);
    answer.respond(ApprovalDecision::Deny);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::TargetDenied);
}

#[test]
fn a_withdrawn_rule_ends_its_session_and_the_next_action_reaches_nothing() {
    for deny in [false, true] {
        let f = fixture();
        f.runtime.attach_run_approver("run", Arc::new(Always));
        let live = session(f.runtime.request(begin("run")));
        let ComputerUseResponse::Observation { observation } = f.runtime.request(observe(&live)).response else {
            panic!("no observation")
        };
        // A refusal for another application, and a rule that does not exist, change nothing.
        f.runtime.upsert_denied_rule("other").unwrap();
        let _ = f.runtime.revoke_rule("no-such-rule");
        let snapshot = f.runtime.read_snapshot();
        assert_eq!(snapshot.active_session.unwrap().id, live.id);
        assert_eq!(snapshot.latest_observation.unwrap().id, observation.id);

        if deny {
            f.runtime.upsert_denied_rule("editor").unwrap();
        } else {
            f.runtime.revoke_rule("grant").unwrap();
        }
        let snapshot = f.runtime.read_snapshot();
        assert!(snapshot.active_session.is_none(), "deny={deny}");
        assert!(snapshot.latest_observation.is_none(), "deny={deny}");
        assert_eq!(last_status(&f), "stopped", "deny={deny}");
        let click = ComputerUseAction::Click { x: 1., y: 1., button: MouseButton::Left, count: 1 };
        for request in [act(&live, &observation.id, click), observe(&live)] {
            assert_eq!(code(&f.runtime.request(request)), ComputerUseErrorCode::SessionNotFound, "deny={deny}");
        }
        assert_eq!(f.script.effects.load(Ordering::SeqCst), 0, "deny={deny}");
        assert!(f.runtime.read_snapshot().latest_observation.is_none());
    }
}

#[test]
fn a_rule_change_with_no_known_outcome_ends_the_session() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    assert!(!is_error(&f.runtime.request(observe(&live))));
    // The rule file can no longer be replaced.
    let file = f.folder.path().join("rules.json");
    let _ = std::fs::remove_file(&file);
    std::fs::create_dir_all(file.join("in-the-way")).unwrap();
    assert!(f.runtime.upsert_denied_rule("other").is_err());
    let snapshot = f.runtime.read_snapshot();
    assert!(snapshot.active_session.is_none());
    assert!(snapshot.latest_observation.is_none());
    assert_eq!(snapshot.authority.applied_state, AppliedState::Unknown);
    assert_eq!(snapshot.authority.stop_error.as_deref(), Some("computer_use_policy_outcome_unknown"));
    assert_eq!(code(&f.runtime.request(observe(&live))), ComputerUseErrorCode::SessionNotFound);
}

#[test]
fn a_yes_that_arrives_after_the_question_was_withdrawn_saves_no_rule() {
    for way in [Way::Nothing, Way::EndRun, Way::Rebind, Way::Again, Way::Stop, Way::ProjectStop, Way::SwitchOff] {
        let f = fixture();
        let questions = person(&f.runtime);
        f.runtime.bind_run_workspace("unrelated", "unrelated-workspace").unwrap();
        let call = send(&f.runtime, begin("run"));
        let (_, answer) = questions.recv_timeout(WAIT).unwrap();
        // The Yes is being checked against the application when it is withdrawn.
        let (reached, go_on) = hold(&f.script.hold_apps);
        assert!(answer.respond(ApprovalDecision::AllowAlways));
        reached.recv_timeout(WAIT).unwrap();
        // Another project's run ending is not a withdrawal.
        f.runtime.end_run("unrelated", StopReason::RunCancelled);
        withdraw(&f, way);
        go_on.send(()).unwrap();
        let reply = call.join().unwrap();
        if way == Way::SwitchOff {
            f.runtime.computer_use_enabled_changed(true);
        }
        if way == Way::Nothing {
            session(reply);
            let saved = rules(&f);
            assert_eq!(saved.len(), 1);
            assert_eq!((&saved[0]["scope"], &saved[0]["sessionId"]), (&"always".into(), &serde_json::Value::Null));
        } else {
            assert_eq!(code(&reply), ComputerUseErrorCode::Interrupted, "{way:?}");
            assert_eq!(rules(&f), Vec::<serde_json::Value>::new(), "{way:?}");
            assert!(no_session(&f), "{way:?}");
            assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 0, "{way:?}");
        }
    }
}

#[test]
fn a_stop_or_switch_off_while_the_yes_is_saved_starts_nothing() {
    for way in [Way::Stop, Way::SwitchOff, Way::EndRun, Way::Rebind] {
        let f = fixture();
        let questions = person(&f.runtime);
        let call = send(&f.runtime, begin("run"));
        let (_, answer) = questions.recv_timeout(WAIT).unwrap();
        let (runtime, enabled) = (f.runtime.clone(), f.enabled.clone());
        *f.records.on_settle.lock().unwrap() = Some(Box::new(move || match way {
            Way::SwitchOff => enabled.store(false, Ordering::SeqCst),
            Way::Stop => drop(runtime.stop_active_session()),
            Way::EndRun => runtime.end_run("run", StopReason::RunCancelled),
            _ => drop(runtime.bind_run_workspace("run", "other-workspace").unwrap()),
        }));
        answer.respond(ApprovalDecision::AllowOnce);
        assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted, "{way:?}");
        assert!(no_session(&f), "{way:?}");
        assert!(f.records.on_settle.lock().unwrap().is_none(), "{way:?}");
    }
}

#[test]
fn allow_once_belongs_to_the_task() {
    let f = fixture();
    let questions = person(&f.runtime);
    let call = send(&f.runtime, begin("run"));
    let (question, answer) = questions.recv_timeout(WAIT).unwrap();
    assert_eq!((question.app_display_name.as_str(), question.control_tier), ("Test Editor", ControlTier::Full));
    // The same question answered twice writes one rule.
    assert!(answer.respond(ApprovalDecision::AllowOnce));
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
    session(call.join().unwrap());
    let saved = rules(&f);
    assert_eq!(saved.len(), 1);
    assert_eq!((&saved[0]["scope"], &saved[0]["sessionId"]), (&"once".into(), &"run".into()));
}

#[test]
fn a_newer_question_replaces_the_older_one_and_its_answer() {
    let f = fixture();
    let questions = person(&f.runtime);
    let first = send(&f.runtime, begin("run"));
    let (old, old_answer) = questions.recv_timeout(WAIT).unwrap();
    let second = send(&f.runtime, begin("run"));
    let (new, _) = questions.recv_timeout(WAIT).unwrap();
    assert_ne!(old.nonce, new.nonce);
    assert_eq!(code(&first.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(!old_answer.respond(ApprovalDecision::AllowAlways));
    assert!(f.runtime.decide_app_access("workspace", &old.nonce, ApprovalDecision::AllowAlways).is_err());
    assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 1);
    f.runtime.decide_app_access("workspace", &new.nonce, ApprovalDecision::Deny).unwrap();
    assert_eq!(code(&second.join().unwrap()), ComputerUseErrorCode::TargetDenied);
    assert_eq!(rules(&f), Vec::<serde_json::Value>::new());
}

#[test]
fn an_answer_from_a_window_of_an_earlier_start_decides_nothing() {
    let nonce = {
        let f = fixture();
        let questions = person(&f.runtime);
        let call = send(&f.runtime, begin("run"));
        let (question, _) = questions.recv_timeout(WAIT).unwrap();
        f.runtime.end_run("run", StopReason::RunCancelled);
        call.join().unwrap();
        question.nonce
    };
    let f = fixture();
    let questions = person(&f.runtime);
    let call = send(&f.runtime, begin("run"));
    let (question, _answer) = questions.recv_timeout(WAIT).unwrap();
    assert_ne!(question.nonce, nonce);
    assert!(f.runtime.decide_app_access("workspace", &nonce, ApprovalDecision::AllowAlways).is_err());
    assert_eq!(rules(&f), Vec::<serde_json::Value>::new());
    f.runtime.end_run("run", StopReason::RunCancelled);
    assert!(is_error(&call.join().unwrap()));
}

#[test]
fn a_waiting_question_survives_another_application_and_ends_with_the_switch() {
    let f = fixture();
    let questions = person(&f.runtime);
    let call = send(&f.runtime, begin("run"));
    let (_, answer) = questions.recv_timeout(WAIT).unwrap();
    assert_eq!(last_status(&f), "waiting_app_approval");
    f.runtime.upsert_denied_rule("other").unwrap();
    assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 1);
    // The switch is off and any request notices it.
    f.enabled.store(false, Ordering::SeqCst);
    assert_eq!(code(&f.runtime.request(envelope("run", ComputerUseRequest::ListApps))), ComputerUseErrorCode::Unavailable);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(!answer.respond(ApprovalDecision::AllowAlways));
    assert_eq!(last_status(&f), "stopped");
}

#[test]
fn reading_the_settings_page_with_the_switch_off_ends_the_session_left_behind() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    f.enabled.store(false, Ordering::SeqCst);
    let status = f.runtime.status().unwrap();
    assert_eq!((&status["enabled"], &status["activeSession"]), (&false.into(), &serde_json::Value::Null));
    assert!(no_session(&f));
    assert_eq!(last_status(&f), "stopped");
    f.enabled.store(true, Ordering::SeqCst);
    assert_eq!(code(&f.runtime.request(observe(&live))), ComputerUseErrorCode::SessionNotFound);
}

#[test]
fn an_application_refused_in_settings_is_never_asked_about() {
    let f = allowed();
    assert!(f.runtime.stop_active_session().ok);
    f.runtime.upsert_denied_rule("editor").unwrap();
    let questions = person(&f.runtime);
    assert_eq!(code(&f.runtime.request(begin("run"))), ComputerUseErrorCode::TargetDenied);
    assert!(questions.try_recv().is_err());
}

#[test]
fn an_agent_cannot_speak_as_the_settings_page() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    for (run, turn) in [("codevalanche-settings", "turn"), ("run", "codevalanche-settings"), ("codevalanche-settings", "codevalanche-settings")] {
        let mut request =
            envelope(run, ComputerUseRequest::StopSession { session_id: live.id.clone(), reason: StopReason::UserRequested });
        request.turn_id = turn.into();
        assert_eq!(code(&f.runtime.request(request)), ComputerUseErrorCode::RequestInvalid, "{run}/{turn}");
        assert_eq!(f.runtime.read_snapshot().active_session.unwrap().id, live.id);
    }
    assert!(f.runtime.stop_active_session().ok);
}

#[test]
fn always_on_a_risky_action_is_asked_again_the_next_time() {
    let f = fixture();
    let first = risky_action(&f);
    let ComputerUseRequest::Act { session_id, target_id, actions, .. } = first.request.clone() else { unreachable!() };
    let questions = person(&f.runtime);
    let call = send(&f.runtime, first);
    questions.recv_timeout(WAIT).unwrap().1.respond(ApprovalDecision::AllowAlways);
    let ComputerUseResponse::ActionCompleted { observation } = call.join().unwrap().response else { panic!("refused") };
    let next = ComputerUseRequest::Act { session_id, target_id, observation_id: observation.id, actions };
    let call = send(&f.runtime, envelope("run", next));
    questions.recv_timeout(WAIT).expect("asked each time").1.respond(ApprovalDecision::Deny);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::ActionConfirmationRequired);
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 1);
}

#[test]
fn typed_text_and_window_titles_never_reach_the_log() {
    let f = fixture();
    f.runtime.attach_run_approver("run", Arc::new(Always));
    let live = session(f.runtime.request(begin("run")));
    let ComputerUseResponse::Observation { observation } = f.runtime.request(observe(&live)).response else {
        panic!("no observation")
    };
    let typed = ComputerUseAction::Type { text: "my secret password 1234".into() };
    assert!(!is_error(&f.runtime.request(act(&live, &observation.id, typed.clone()))));
    // The same text in a refused action.
    assert!(is_error(&f.runtime.request(act(&live, "stale", typed))));
    f.runtime.end_run("run", StopReason::RunCancelled);
    let log = f.records.journal.lock().unwrap().join("\n");
    assert!(log.contains("computer_use.refused") && log.contains("computer_use.run_ended"), "{log}");
    for private in ["secret", "password", "1234", "Test document"] {
        assert!(!log.contains(private), "{log}");
    }
}

#[test]
fn a_rule_withdrawn_while_the_session_starts_leaves_no_session() {
    for deny in [false, true] {
        let f = allowed();
        let (reached, go_on) = hold(&f.script.hold_windows);
        let call = send(&f.runtime, begin("run"));
        reached.recv_timeout(WAIT).unwrap();
        let runtime = f.runtime.clone();
        let change = std::thread::spawn(move || {
            if deny { runtime.upsert_denied_rule("editor").map(drop) } else { runtime.revoke_rule("grant").map(drop) }
        });
        go_on.send(()).unwrap();
        let answer = call.join().unwrap();
        change.join().unwrap().unwrap();
        assert!(no_session(&f), "deny={deny}");
        // Whichever came first, the session that was starting is of no use now.
        if let ComputerUseResponse::SessionStarted { session } = answer.response {
            assert_eq!(code(&f.runtime.request(observe(&session))), ComputerUseErrorCode::SessionNotFound, "deny={deny}");
        }
        assert!(f.runtime.read_snapshot().latest_observation.is_none());
    }
}

#[test]
fn stopping_one_project_does_not_withdraw_the_run_of_another() {
    let f = allowed();
    let live = session(f.runtime.request(begin("run")));
    f.runtime.bind_run_workspace("elsewhere", "other-workspace").unwrap();
    f.runtime.attach_run_approver("elsewhere", Arc::new(Always));
    let (reached, go_on) = hold(&f.script.hold_setting);
    let other = send(&f.runtime, envelope("elsewhere", ComputerUseRequest::ListApps));
    reached.recv_timeout(WAIT).unwrap();
    assert!(f.runtime.stop_workspace_session("workspace", &live.id).unwrap().ok);
    go_on.send(()).unwrap();
    let answer = other.join().unwrap();
    assert!(matches!(answer.response, ComputerUseResponse::Apps { .. }), "{answer:?}");
    // The person can let it use the computer again without a new run.
    let started = (0..100).find_map(|_| match f.runtime.request(begin("elsewhere")).response {
        ComputerUseResponse::SessionStarted { session } => Some(session),
        _ => None,
    });
    assert_eq!(started.expect("the other project could never start").run_id, "elsewhere");
}

#[test]
fn the_host_starts_with_the_first_request_and_not_for_a_switched_off_settings_page() {
    let f = fixture();
    f.enabled.store(false, Ordering::SeqCst);
    assert_eq!(f.runtime.status().unwrap()["enabled"], false);
    assert!(!f.runtime.native_host().is_started());
    f.enabled.store(true, Ordering::SeqCst);
    assert!(!is_error(&f.runtime.request(envelope("run", ComputerUseRequest::ListApps))));
    assert!(f.runtime.native_host().is_started());
}

/// A second conversation of the same project, whose questions the test answers.
fn second_conversation(f: &Fixture) -> mpsc::Receiver<(ApprovalQuestion, ApprovalResponder)> {
    let (sender, questions) = mpsc::channel();
    f.runtime.bind_run_workspace("second", "workspace").unwrap();
    f.runtime.attach_run_approver("second", Arc::new(Person(sender)));
    questions
}

#[test]
fn stopping_a_project_makes_every_conversation_of_it_ask_again() {
    let f = allowed();
    let second = second_conversation(&f);
    let live = session(f.runtime.request(begin("run")));
    // The other conversation is in the middle of a request.
    let (reached, go_on) = hold(&f.script.hold_setting);
    let busy = send(&f.runtime, envelope("second", ComputerUseRequest::ListApps));
    reached.recv_timeout(WAIT).unwrap();
    assert!(f.runtime.stop_workspace_session("workspace", &live.id).unwrap().ok);
    go_on.send(()).unwrap();
    assert_eq!(code(&busy.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(no_session(&f));
    // A Yes in the first conversation is not a Yes for the second.
    let questions = person(&f.runtime);
    let (call, answer) = asked_again(&f, &questions);
    answer.respond(ApprovalDecision::AllowAlways);
    let again = session(call.join().unwrap());
    agent_stop(&f, &again);
    let call = send(&f.runtime, begin("second"));
    let (_, answer) = second.recv_timeout(WAIT).expect("the second conversation took the computer without asking");
    answer.respond(ApprovalDecision::Deny);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::TargetDenied);
}

/// A start may be refused while the runtime still closes the session before it.
fn started(f: &Fixture, run: &str) -> ComputerUseSession {
    (0..100)
        .find_map(|_| match f.runtime.request(begin(run)).response {
            ComputerUseResponse::SessionStarted { session } => Some(session),
            _ => None,
        })
        .expect("the conversation could never start")
}
/// `run` works in the application while `asker`, stopped earlier, asks for it back.
fn asks_while_another_works(f: &Fixture, asker: &str, workspace: &str) -> (ComputerUseSession, Call, ApprovalResponder) {
    f.runtime.bind_run_workspace(asker, workspace).unwrap();
    f.runtime.attach_run_approver(asker, Arc::new(Always));
    let first = started(f, asker);
    assert!(f.runtime.stop_workspace_session(workspace, &first.id).unwrap().ok);
    let live = started(f, "run");
    assert!(!is_error(&f.runtime.request(observe(&live))));
    let (sender, questions) = mpsc::channel();
    f.runtime.attach_run_approver(asker, Arc::new(Person(sender)));
    let call = send(&f.runtime, begin(asker));
    let (_, answer) = questions.recv_timeout(WAIT).unwrap();
    // The card of the question carries the session at work only in that session's own project.
    let shown = f.records.activity.lock().unwrap().last().unwrap().clone();
    let own = (workspace == "workspace").then(|| live.id.clone());
    assert_eq!((shown.workspace_id.as_str(), shown.session_id), (workspace, own));
    (live, call, answer)
}

#[test]
fn stop_closes_the_question_of_one_conversation_and_the_work_of_the_other() {
    let f = allowed();
    let (live, call, answer) = asks_while_another_works(&f, "second", "workspace");
    assert!(f.runtime.stop_workspace_session("workspace", &live.id).unwrap().ok);
    assert!(!answer.respond(ApprovalDecision::AllowAlways), "a late Yes was taken");
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert!(no_session(&f));
    let questions = person(&f.runtime);
    let (call, answer) = asked_again(&f, &questions);
    answer.respond(ApprovalDecision::Deny);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::TargetDenied);
}

#[test]
fn stopping_a_question_leaves_the_project_at_work_untouched() {
    let f = allowed();
    let (live, call, answer) = asks_while_another_works(&f, "elsewhere", "other-workspace");
    let seen = f.runtime.read_snapshot().latest_observation.unwrap();
    // The name of another project's session stops nothing here; the question has its own.
    assert!(f.runtime.stop_workspace_session("other-workspace", &live.id).is_err());
    assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 1);
    let stopped = f.runtime.stop_workspace_session("other-workspace", "pending-elsewhere").unwrap();
    assert!(stopped.ok && stopped.active_session_id.is_none());
    assert!(!answer.respond(ApprovalDecision::AllowAlways), "a late Yes was taken");
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    let snapshot = f.runtime.read_snapshot();
    assert_eq!(snapshot.active_session.unwrap().id, live.id);
    assert_eq!(snapshot.latest_observation.unwrap().id, seen.id);
    let click = ComputerUseAction::Click { x: 1., y: 1., button: MouseButton::Left, count: 1 };
    assert!(!is_error(&f.runtime.request(act(&live, &seen.id, click))));
    // With no question left there, that name stops nothing in the other project.
    assert!(f.runtime.stop_workspace_session("other-workspace", &live.id).is_err());
}

#[test]
fn stop_pressed_over_a_risky_question_closes_it_and_runs_nothing() {
    let f = fixture();
    let action = risky_action(&f);
    let live = f.runtime.read_snapshot().active_session.unwrap();
    let questions = person(&f.runtime);
    let call = send(&f.runtime, action);
    let (question, answer) = questions.recv_timeout(WAIT).unwrap();
    assert!(question.risky_action.is_some());
    // What the card shows is the session at work, so that is what it stops.
    let shown = f.records.activity.lock().unwrap().last().unwrap().session_id.clone().unwrap();
    assert_eq!(shown, live.id);
    // Another project cannot stop it by that name.
    assert!(f.runtime.stop_workspace_session("other-workspace", &shown).is_err());
    assert!(f.runtime.stop_workspace_session("workspace", &shown).unwrap().ok);
    assert!(!answer.respond(ApprovalDecision::AllowOnce), "a late Yes was taken");
    assert!(f.runtime.decide_app_access("workspace", &question.nonce, ApprovalDecision::AllowOnce).is_err());
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::Interrupted);
    assert_eq!(f.script.effects.load(Ordering::SeqCst), 0);
    assert_eq!(f.runtime.read_snapshot().authority.pending_approvals, 0);
    assert!(no_session(&f));
    assert_eq!(last_status(&f), "stopped");
    let (call, answer) = asked_again(&f, &questions);
    answer.respond(ApprovalDecision::Deny);
    assert_eq!(code(&call.join().unwrap()), ComputerUseErrorCode::TargetDenied);
}
