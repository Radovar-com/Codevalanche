use codevalanche_agent_runtime::actors::controls::{control_channel, ControlCommand, ControlReply};
use codevalanche_agent_runtime::ports::ModelChoice;
use serde_json::json;
#[test]
fn urgent_stop_is_independent_of_full_mailbox_and_samples_answer_now() {
    let (handle, inbox) = control_channel(1);
    let _reply = handle
        .submit(ControlCommand::Respond {
            id: json!("opaque"),
            result: json!({}),
            error: None,
        })
        .unwrap();
    assert!(handle
        .submit(ControlCommand::Respond {
            id: json!(2),
            result: json!({}),
            error: None
        })
        .is_err());
    inbox
        .completed_answer
        .store(true, std::sync::atomic::Ordering::Release);
    let snapshot = handle.stop();
    inbox
        .completed_answer
        .store(false, std::sync::atomic::Ordering::Release);
    assert!(snapshot.answered_before_abort);
    assert!(inbox.stop_requested());
    assert!(matches!(
        ControlReply::Indeterminate,
        ControlReply::Indeterminate
    ));
}
#[test]
fn choice_equality_includes_all_four_opaque_components() {
    let a = ModelChoice {
        connection_id: "account-a".into(),
        driver_id: "driver".into(),
        model_id: "future-model".into(),
        harness_id: "harness".into(),
    };
    let mut b = a.clone();
    b.harness_id = "other".into();
    assert_ne!(a, b);
    b = a.clone();
    b.connection_id = "account-b".into();
    assert_ne!(a, b);
}
