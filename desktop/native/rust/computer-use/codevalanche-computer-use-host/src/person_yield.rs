use codevalanche_computer_use_protocol::{
    ComputerUseAction, ComputerUseError, ComputerUseErrorCode,
};

/// Whether the action takes the foreground or injects input, and so must
/// yield to the person's own key or button presses (CU-W07). Exhaustive on
/// purpose: a new action kind must decide.
pub(crate) fn contends_with_person(action: &ComputerUseAction) -> bool {
    match action {
        ComputerUseAction::Click { .. }
        | ComputerUseAction::Type { .. }
        | ComputerUseAction::Press { .. }
        | ComputerUseAction::Scroll { .. }
        | ComputerUseAction::Drag { .. } => true,
        ComputerUseAction::Invoke { .. } | ComputerUseAction::SetValue { .. } => false,
    }
}

/// CU-W07 (M-CU::UX05): the person used the keyboard or mouse after the
/// observation an action batch was planned from.
pub(crate) fn human_intervened(actions_already_sent: usize) -> ComputerUseError {
    let mut message = String::from(
        "The person used the keyboard or mouse after the screenshot, so Computer Use \
         yielded and sent nothing more. Observe again when they are done.",
    );
    if actions_already_sent > 0 {
        message.push_str(&format!(
            " {actions_already_sent} earlier action(s) of this batch were already sent and may have been applied."
        ));
    }
    ComputerUseError::new(ComputerUseErrorCode::ObservationStale, message, true)
}
