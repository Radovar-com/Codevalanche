use super::*;

#[test]
fn releasing_a_round_cancels_its_already_admitted_request() {
    use std::sync::atomic::{AtomicBool,Ordering};
    let runtime=RuntimeSupervisor::new();
    let round=runtime.leases.acquire().into_round().unwrap();
    let cancelled=Arc::new(AtomicBool::new(false));
    let mut request=round.request_lease(Arc::clone(&cancelled)).unwrap();
    assert_eq!(runtime.leases.active(),1);
    drop(round);
    assert!(cancelled.load(Ordering::Acquire),"release must have an effect on the round's in-flight request");
    assert_eq!(request.commit_round_authority().unwrap_err().code,"round_request_cancelled");
    drop(request);
    assert_eq!(runtime.leases.active(),0);
}

#[test]
fn round_request_authority_is_isolated_and_commit_precedes_later_release() {
    use std::sync::atomic::{AtomicBool,Ordering};
    let runtime=RuntimeSupervisor::new();
    let a=runtime.leases.acquire().into_round().unwrap();let b=runtime.leases.acquire().into_round().unwrap();
    let fa=Arc::new(AtomicBool::new(false));let fb=Arc::new(AtomicBool::new(false));
    let mut ra=a.request_lease(Arc::clone(&fa)).unwrap();let mut rb=b.request_lease(Arc::clone(&fb)).unwrap();
    drop(a);assert!(fa.load(Ordering::Acquire));assert!(!fb.load(Ordering::Acquire));
    assert!(ra.commit_round_authority().is_err());rb.commit_round_authority().unwrap();
    drop(b);assert!(!fb.load(Ordering::Acquire),"release after commit cannot retract output");
    drop(ra);drop(rb);assert_eq!(runtime.leases.active(),0);
}

#[test]
fn admitted_round_requests_do_not_deadlock_behind_a_switch_waiting_for_that_round() {
    let runtime=RuntimeSupervisor::new();let round=runtime.leases.acquire().into_round().unwrap();
    assert!(!runtime.leases.begin_drain(Duration::ZERO));
    let flag=Arc::new(std::sync::atomic::AtomicBool::new(false));
    let request=round.request_lease(flag).unwrap();
    assert_eq!(runtime.leases.active(),1);drop(request);drop(round);
    assert!(runtime.leases.begin_drain(Duration::ZERO));runtime.leases.end_drain();
}

#[test]
fn stop_invalidates_rounds_and_a_late_release_cannot_release_a_new_round() {
    let runtime = RuntimeSupervisor::new();
    let old = runtime.leases.acquire().into_round().unwrap();
    assert!(old.is_valid());
    runtime.stop();
    assert!(!old.is_valid(), "a stopped claim must not be published against a later ready snapshot");
    assert_eq!(runtime.leases.rounds(), 0);
    let new = runtime.leases.acquire().into_round().unwrap();
    assert!(new.is_valid());
    let new_clock = runtime.leases.state.lock().unwrap().last_activity;
    drop(old);
    assert!(new.is_valid(), "an old release cannot invalidate the replacement claim");
    let after_old_release = runtime.leases.state.lock().unwrap().last_activity;
    assert_eq!(after_old_release, new_clock,
        "an invalidated old round must not restart the new instance's idle clock");
    assert_eq!(runtime.leases.rounds(), 1);
    drop(new);
    assert_eq!(runtime.leases.rounds(), 0);
    let ended_clock = runtime.leases.state.lock().unwrap().last_activity;
    assert!(ended_clock.is_some(), "a valid current completion still stamps activity");
    let stale = runtime.leases.acquire();
    runtime.stop();
    assert_eq!(stale.into_round().err().unwrap().code, crate::instance_binding::CHANGED);
    assert_eq!(runtime.leases.active(), 0);
}

#[test]
fn concurrent_request_leases_release_independently_and_allow_idle_only_when_both_end() {
    let leases = Arc::new(Leases::default());
    let one = leases.acquire();
    let two = leases.acquire();
    assert_eq!(leases.active(), 2);
    drop(one); assert_eq!(leases.active(), 1);
    assert!(!leases.begin_drain(Duration::ZERO)); leases.end_drain();
    drop(two); assert_eq!(leases.active(), 0);
    assert!(leases.state.lock().unwrap().last_activity.is_some());
    assert!(leases.begin_drain(Duration::ZERO)); leases.end_drain();
}

/// D10: a pending switch makes new bound work WAIT (base rule for every
/// request), and the waiting work holds no claim, so it cannot starve the switch.
#[test]
fn a_pending_switch_makes_bound_work_wait_without_starving_the_switch() {
    let leases = Arc::new(Leases::default());
    let held = leases.acquire();
    assert!(!leases.begin_drain(Duration::ZERO));
    let waiting = Arc::clone(&leases);
    let handle = std::thread::spawn(move || waiting.acquire());
    std::thread::sleep(Duration::from_millis(60));
    assert_eq!(leases.active(), 1, "the waiting request is not counted against the drain");
    drop(held); assert_eq!(leases.active(), 0);
    leases.end_drain();
    let admitted = handle.join().expect("the waiting request resumed");
    assert_eq!(leases.active(), 1);
    drop(admitted); assert_eq!(leases.active(), 0);
}

fn binding(engine_generation: u64) -> String {
    json!({"engineGeneration":engine_generation,"modelGeneration":1,"planVersion":"a".repeat(64),"contextWindowTokens":32768}).to_string()
}

#[test]
fn a_malformed_binding_is_refused_before_anything_starts() {
    let runtime = RuntimeSupervisor::new();
    runtime.stop();
    let mut reloads = 0;
    let refused = runtime.chat_lease_bound_with("fixture", 3, "{}", || { reloads += 1; Ok(()) }).err().unwrap();
    assert_eq!(refused.code, "local_engine_instance_binding_invalid");
    assert_eq!(reloads, 0);
    assert_eq!(runtime.leases.active(), 0);
    assert_eq!(runtime.snapshot(3)["status"], "installed_stopped");
}

#[test]
fn a_stopped_model_is_reloaded_once_and_a_reload_that_yields_nothing_is_a_changed_instance() {
    let runtime = RuntimeSupervisor::new();
    let before = runtime.snapshot(3)["modelGeneration"].as_u64().unwrap();
    runtime.stop();
    assert!(runtime.snapshot(3)["modelGeneration"].as_u64().unwrap() > before);
    let mut reloads = 0;
    let refused = runtime.chat_lease_bound_with("fixture", 3, &binding(3), || { reloads += 1; Ok(()) }).err().unwrap();
    assert_eq!(refused.code, crate::instance_binding::CHANGED);
    assert_eq!(reloads, 1, "one reload per request, never a loop");
    assert_eq!(runtime.leases.active(), 0, "no claim leaks on the refusal");
    // A different control plane is never re-admitted, and nothing is started for it.
    let refused = runtime.chat_lease_bound_with("fixture", 3, &binding(4), || panic!("no reload")).err().unwrap();
    assert_eq!(refused.code, crate::instance_binding::CHANGED);
    assert_eq!(runtime.leases.active(), 0);
}

#[test]
fn a_stop_during_the_reload_wins_and_its_refusal_reaches_the_request() {
    let runtime = RuntimeSupervisor::new();
    let refused = runtime.chat_lease_bound_with("fixture", 3, &binding(3), || Err(start_cancelled_refusal())).err().unwrap();
    assert_eq!(refused.code, "codevalanche_engine_start_cancelled");
    assert_eq!(runtime.leases.active(), 0);
}
