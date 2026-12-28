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

/// Where Claude does not replay messages, "read" is shown only once the main
/// turn answers after the write; a subagent's words never prove it.
#[test]
fn a_message_reads_as_read_only_after_the_main_turns_own_next_answer() {
    const SESSION: &str = "11111111-1111-4111-8111-111111111111";
    let run = || {
        let mut c = Collector::new(json!({}));
        c.set_turn_result_policy(|_| codevalanche_claude_adapter::TurnVerdict::Continue);
        let seen = Rc::new(RefCell::new(Vec::<Value>::new()));
        let sink = seen.clone();
        c.set_steer_pickup_handler(move |pickup| sink.borrow_mut().push(pickup));
        feed(&mut c, json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
        (c, seen)
    };
    let (mut c, seen) = run();
    feed(&mut c, json!({"type":"assistant","message":{"id":"tool","model":"fixture-model","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}));
    assert_eq!(c.active_turn_id(), format!("{SESSION}#1"));
    c.note_steer_delivered("m-1", None);
    assert!(seen.borrow().is_empty(), "written is not read");
    feed(&mut c, json!({"type":"assistant","parent_tool_use_id":"t1","message":{"id":"child","model":"fixture-model","content":[{"type":"text","text":"child"}]}}));
    assert!(seen.borrow().is_empty(), "a subagent does not answer for the main turn");
    feed(&mut c, assistant("answer"));
    feed(&mut c, result());
    assert_eq!(*seen.borrow(), [json!({"messageId":"m-1","deliveredTurnId":format!("{SESSION}#1"),"turnId":format!("{SESSION}#1"),"sameTurn":true,"outputsAfterDelivery":1})]);
    assert_eq!(c.active_turn_id(), format!("{SESSION}#2"));

    let (mut c, seen) = run();
    feed(&mut c, assistant("last answer"));
    c.note_steer_delivered("m-late", None);
    feed(&mut c, result());
    assert!(seen.borrow().is_empty(), "a turn that wrote nothing after the message has not read it");
    feed(&mut c, assistant("next turn"));
    let pickup = seen.borrow()[0].clone();
    assert_eq!((&pickup["sameTurn"], &pickup["deliveredTurnId"], &pickup["turnId"]), (&json!(false), &json!(format!("{SESSION}#1")), &json!(format!("{SESSION}#2"))));
}
