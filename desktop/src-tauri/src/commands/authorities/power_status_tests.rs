//! The status answer refuses every renamed, missing or mistyped member.
use super::tests::status_frame;
use super::*;

#[test]
fn shell_reply_status_mutations() {
    let frame = status_frame(true, 2);
    assert!(read_power_frame(&frame).is_some());
    let count = crate::commands::shell_reply::tests::probe::<Status>(|| PowerStatus::send(Status {
        ok: Flag,
        status: StatusFrame(frame.clone()),
        authority_available: true,
        active_task_count: 3,
        hold_reason: HoldReason("holding"),
        activity_state: ActivityState("active"),
    }));
    assert_eq!(count, 21);
}
