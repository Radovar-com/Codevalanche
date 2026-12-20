//! Real collector/flow boundary: a completed background result cannot detach
//! definitely-written owner input, and a replay invalidates that older result.
use codevalanche_claude_adapter::{Collector, StreamAction, StreamFlow, NATIVE_REPLAY_ACK_WAIT_MS};
use serde_json::{json, Value};
use std::{cell::RefCell, rc::Rc};

fn feed(collector: &mut Collector, frame: Value) {
    collector.ingest_stdout(&format!("{frame}\n"));
}
fn result() -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"answer","session_id":"11111111-1111-4111-8111-111111111111"})
}
fn replay(text: &str) -> Value {
    json!({"type":"user","isReplay":true,"message":{"role":"user","content":text}})
}
fn assistant(id: &str) -> Value {
    json!({"type":"assistant","message":{"id":id,"model":"fixture-model","content":[{"type":"text","text":id}]}})
}
fn collector(native_replay: bool, pending: bool) -> (Collector, Rc<RefCell<StreamFlow>>) {
    let mut collector = Collector::new(json!({"replayUserMessages":native_replay}));
    let flow = Rc::new(RefCell::new(StreamFlow::new(native_replay, false)));
    let policy = flow.clone();
    collector.set_turn_result_policy(move |state| policy.borrow_mut().on_turn_result(state, 0));
    let pickup = flow.clone();
    collector.set_steer_pickup_handler(move |value| pickup.borrow_mut().on_steer_picked_up(&value));
    feed(
        &mut collector,
        json!({"type":"system","subtype":"init","session_id":"11111111-1111-4111-8111-111111111111","model":"fixture-model"}),
    );
    if native_replay {
        feed(&mut collector, replay("initial"));
    }
    feed(&mut collector, assistant("before"));
    feed(
        &mut collector,
        json!({"type":"system","subtype":"task_started","task_id":"background","is_backgrounded":true,"task_type":"local_agent"}),
    );
    if pending {
        flow.borrow_mut().note_follow_up_delivered();
        collector.note_steer_delivered("owner-message", Some("correction π"));
    }
    feed(&mut collector, result());
    (collector, flow)
}

#[test]
fn background_release_waits_for_a_known_native_replay() {
    let (mut collector, flow) = collector(true, true);
    assert_eq!(flow.borrow().pending_follow_ups(), 1);
    assert!(
        collector.release_background_hold().is_none(),
        "a policy Continue with owed input is not a finished foreground"
    );
    assert!(!collector.has_terminal_outcome());
}

#[test]
fn exact_replay_invalidates_the_previous_result_hold_until_its_own_result() {
    let (mut collector, flow) = collector(true, true);
    feed(&mut collector, replay("correction π"));
    assert_eq!(flow.borrow().pending_follow_ups(), 0);
    let pickups = flow
        .borrow_mut()
        .take_actions()
        .into_iter()
        .filter_map(|action| {
            if let StreamAction::PickedUp(value) = action {
                Some(value)
            } else {
                None
            }
        })
        .collect::<Vec<_>>();
    assert_eq!(pickups.len(), 1);
    assert_eq!(pickups[0]["messageId"], "owner-message");
    assert_eq!(
        pickups[0]["sameTurn"], false,
        "the provider already closed its earlier turn"
    );
    assert!(
        collector.release_background_hold().is_none(),
        "pickup starts ongoing work; its older result cannot finalize it"
    );
    assert!(!collector.has_terminal_outcome());
    feed(&mut collector, assistant("corrected answer"));
    feed(&mut collector, result());
    assert!(
        collector.release_background_hold().is_some(),
        "a new real result may release the genuine background hold"
    );
    assert!(collector.has_terminal_outcome());
}

#[test]
fn unmatched_replay_cannot_clear_the_pending_identity_or_release() {
    let (mut collector, flow) = collector(true, true);
    feed(&mut collector, replay("different words"));
    assert_eq!(flow.borrow().pending_follow_ups(), 1);
    assert!(collector.release_background_hold().is_none());
    assert!(!flow
        .borrow_mut()
        .take_actions()
        .iter()
        .any(|action| matches!(action, StreamAction::PickedUp(_))));
}

#[test]
fn explicit_missing_replay_drain_still_allows_release_without_pickup() {
    let (mut collector, flow) = collector(true, true);
    flow.borrow_mut().poll(NATIVE_REPLAY_ACK_WAIT_MS + 1);
    let actions = flow.borrow_mut().take_actions();
    assert!(actions
        .iter()
        .any(|action| matches!(action, StreamAction::ReplayAckMissing)));
    assert!(!actions
        .iter()
        .any(|action| matches!(action, StreamAction::PickedUp(_))));
    collector.note_input_drained_after_missing_replay();
    assert!(collector.release_background_hold().is_some());
}

#[test]
fn no_pending_input_keeps_the_existing_background_release() {
    let (mut collector, flow) = collector(true, false);
    assert_eq!(flow.borrow().pending_follow_ups(), 0);
    assert!(collector.release_background_hold().is_some());
    assert!(collector.has_terminal_outcome());
}

#[test]
fn legacy_fallback_pickup_also_invalidates_the_older_result() {
    let (mut collector, _) = collector(false, true);
    assert!(collector.release_background_hold().is_none());
    feed(&mut collector, assistant("new provider message"));
    assert!(collector.release_background_hold().is_none());
    assert!(!collector.has_terminal_outcome());
    feed(&mut collector, result());
    assert!(collector.release_background_hold().is_some());
}
