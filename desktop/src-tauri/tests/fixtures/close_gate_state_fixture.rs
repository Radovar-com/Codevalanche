//! Compiled against the unchanged pure-state section of close_gate.rs by
//! run-close-fixtures.ps1. No Tauri window/runtime or user profile is created.
use super::*;

#[test]
fn accepted_answer_changes_visibility_without_releasing_the_renderer_before_save() {
    let gate = StudioCloseGate::default();
    gate.on_signal(CloseGateSignal::Listening);
    let CloseDecision::AskStudio { request } = gate.on_close_requested() else {
        panic!("not held")
    };
    gate.on_signal(CloseGateSignal::Asking);
    let accepted =
        CloseGateSignal::parse("accepted").expect("accepted verdict has no native visibility hook");
    let step = gate.on_signal(accepted);
    assert_eq!(step.action, GateAction::HideWhileSaving, "accepted must hide without bypassing save/arm");
    assert_eq!(step.held_for, None, "the held close ended before save/arm");
    assert_eq!(gate.on_ack_deadline(request), None);
    assert_eq!(
        gate.on_signal(CloseGateSignal::Quit).action,
        GateAction::CloseNow
    );
}

#[test]
fn cancel_restores_the_window_hidden_for_a_pending_close() {
    let gate = StudioCloseGate::default();
    gate.on_signal(CloseGateSignal::Listening);
    assert!(matches!(
        gate.on_close_requested(),
        CloseDecision::AskStudio { .. }
    ));
    gate.on_signal(CloseGateSignal::Asking);
    assert_eq!(
        gate.on_signal(CloseGateSignal::Stay).action,
        GateAction::BringToFront
    );
    assert_eq!(
        gate.on_signal(CloseGateSignal::Stay).action,
        GateAction::Nothing
    );
    assert!(matches!(
        gate.on_close_requested(),
        CloseDecision::AskStudio { .. }
    ));
}

#[test]
fn confirmation_and_timeout_still_release_only_the_close_they_own() {
    let gate = StudioCloseGate::default();
    gate.on_signal(CloseGateSignal::Listening);
    let CloseDecision::AskStudio { request } = gate.on_close_requested() else {
        panic!("not held")
    };
    gate.on_signal(CloseGateSignal::Asking);
    assert_eq!(
        gate.on_ack_deadline(request),
        None,
        "the person's open question must survive the ACK deadline"
    );
    assert_eq!(
        gate.on_signal(CloseGateSignal::Showing).action,
        GateAction::BringToFront
    );
    assert_eq!(
        gate.on_signal(CloseGateSignal::Quit).action,
        GateAction::CloseNow
    );
    assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
    let CloseDecision::AskStudio { request: next } = gate.on_close_requested() else {
        panic!("not held again")
    };
    assert_eq!(
        gate.on_ack_deadline(request),
        None,
        "old timer closed a later request"
    );
    assert!(gate.on_ack_deadline(next).is_some());
    assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
}

#[test]
fn background_close_only_intercepts_a_busy_x_with_a_reachable_tray() {
    for active in [0, 1, 3] {
        for available in [false, true] {
            for exiting in [false, true] {
                let gate = StudioCloseGate::default();
                gate.on_signal(CloseGateSignal::Listening);
                let hide = gate.close_to_tray(active, available, exiting);
                assert_eq!(hide, active > 0 && available && !exiting);
                if hide {
                    // Nothing was held. On returning, an idle X asks normally.
                    assert_eq!(gate.on_signal(CloseGateSignal::Quit).action, GateAction::Nothing);
                    assert!(!gate.close_to_tray(0, true, false));
                }
                assert!(matches!(gate.on_close_requested(), CloseDecision::AskStudio { .. }));
            }
        }
    }
}

#[test]
fn explicit_exit_preserves_cancel_accept_and_the_one_shot_release() {
    for active in [0, 2] {
        let gate = StudioCloseGate::default();
        gate.on_signal(CloseGateSignal::Listening);
        gate.mark_exit(true);
        assert!(!gate.close_to_tray(active, true, false));
        assert!(matches!(gate.on_close_requested(), CloseDecision::AskStudio { .. }));
        assert!(!gate.close_to_tray(1, true, false), "a pending question stays open");
        assert_eq!(gate.on_signal(CloseGateSignal::Stay).action, GateAction::BringToFront);
        assert!(gate.close_to_tray(1, true, false), "a later X can hide");
        gate.mark_exit(true);
        assert!(!gate.close_to_tray(active, true, false));
        assert!(matches!(gate.on_close_requested(), CloseDecision::AskStudio { .. }));
        assert_eq!(gate.on_signal(CloseGateSignal::Quit).action, GateAction::CloseNow);
        assert!(!gate.close_to_tray(1, true, false));
        assert_eq!(gate.on_close_requested(), CloseDecision::Proceed);
        assert!(gate.close_to_tray(1, true, false));
    }
}

#[test]
fn a_failed_menu_request_does_not_turn_the_next_x_into_an_exit() {
    let gate = StudioCloseGate::default();
    gate.mark_exit(true);
    gate.mark_exit(false);
    assert!(gate.close_to_tray(1, true, false));
}
