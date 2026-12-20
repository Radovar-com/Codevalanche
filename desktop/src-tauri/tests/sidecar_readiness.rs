use codevalanche_desktop_shell::sidecar::{ReadinessPlan, SidecarError};
use std::time::Duration;

#[test]
fn submillisecond_poll_intervals_do_not_divide_by_zero() -> Result<(), SidecarError> {
    let plan = ReadinessPlan::new(43120, Duration::from_nanos(5), Duration::from_nanos(2))?;
    assert_eq!(plan.max_attempts, 3);
    Ok(())
}

#[test]
fn fractional_millisecond_deadlines_round_up_only_after_division() -> Result<(), SidecarError> {
    let plan = ReadinessPlan::new(43120, Duration::from_micros(1500), Duration::from_millis(1))?;
    assert_eq!(plan.max_attempts, 2);
    Ok(())
}

#[test]
fn unrepresentable_attempt_counts_are_refused() {
    let result = ReadinessPlan::new(43120, Duration::MAX, Duration::from_millis(1));
    assert_eq!(result, Err(SidecarError::ReadinessPlanInvalid));
}
