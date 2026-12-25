use super::*;

pub(super) fn session_not_found() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::SessionNotFound,
        "The Computer Use session is not active.",
        false,
    )
}

/// CU3-26n: what an agent reads when it tries to open an app after the person
/// stopped Computer Use (Stop or Esc). It used to read "authority was
/// withdrawn" and told the person to "reactivate Computer Use", which has no
/// button. Starting a session asks the person once and reopens everything.
pub(super) fn stopped_by_person_error() -> ComputerUseError {
    // Interrupted, not AppApprovalRequired: the approval card is asked for a
    // window (begin_session), and launching has none to show.
    ComputerUseError::new(
        ComputerUseErrorCode::Interrupted,
        "The user stopped Computer Use. Call computer_begin_session on any open window: \
         Codevalanche asks the user once, and after that you can open and control apps again. \
         Do not ask the user to reactivate anything.",
        false,
    )
}

pub(super) fn owned_cleanup_error() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        "computer_use_owned_input_cleanup_unconfirmed",
        false,
    )
}

pub(super) fn target_not_found() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::TargetNotFound,
        "The requested application window is no longer available.",
        true,
    )
}

pub(super) fn current_time_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
