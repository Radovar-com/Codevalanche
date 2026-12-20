//! Ownership is the accepted prefix of our input, never the OS's global held state.
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum InputCode {
    Key(u16),
    // E0 is part of the physical key identity, including accepted prefixes.
    ExtendedKey(u16),
    // In-memory only. Never log or persist Unicode units.
    Unicode(u16),
    Button(u8),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum InputTransition {
    None,
    Down(InputCode),
    Up(InputCode),
}

#[derive(Default)]
pub(crate) struct InputOwnership {
    held: Vec<InputCode>,
}

impl InputOwnership {
    pub fn pending_count(&self) -> usize {
        self.held.len()
    }

    pub fn validate(
        &self,
        events: &[InputTransition],
        human_held: impl Fn(InputCode) -> bool,
    ) -> Result<(), ComputerUseError> {
        if !self.held.is_empty()
            && events
                .iter()
                .any(|event| !matches!(event, InputTransition::Up(_)))
        {
            return Err(interrupted(
                "Previously accepted agent input still needs cleanup.",
            ));
        }
        let mut planned: BTreeSet<_> = self.held.iter().copied().collect();
        for event in events {
            match *event {
                InputTransition::Down(code) => {
                    if human_held(code) || !planned.insert(code) {
                        return Err(interrupted(
                            "A held input conflicts with the person's gesture.",
                        ));
                    }
                }
                InputTransition::Up(code) => {
                    if human_held(code) {
                        return Err(interrupted("The person's held input must not be released."));
                    }
                    if !planned.remove(&code) {
                        return Err(interrupted("No accepted agent down owns this release."));
                    }
                }
                InputTransition::None => {}
            }
        }
        Ok(())
    }

    pub fn record_accepted(
        &mut self,
        events: &[InputTransition],
        accepted: usize,
        filtered: impl Fn(InputTransition) -> bool,
    ) {
        for event in events.iter().take(accepted) {
            if filtered(*event) {
                continue;
            }
            match *event {
                InputTransition::Down(code) => {
                    if !self.held.contains(&code) {
                        self.held.push(code);
                    }
                }
                InputTransition::Up(code) => {
                    self.held.retain(|held| *held != code);
                }
                _ => {}
            }
        }
    }

    pub fn cleanup_plan(&self, human_held: impl Fn(InputCode) -> bool) -> Vec<InputCode> {
        self.held
            .iter()
            .rev()
            .copied()
            .filter(|code| !human_held(*code))
            .collect()
    }
}

fn interrupted(message: &str) -> ComputerUseError {
    ComputerUseError::new(ComputerUseErrorCode::Interrupted, message, false)
}

#[cfg(test)]
#[cfg_attr(
    windows,
    expect(
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
mod tests {
    use super::*;
    use InputTransition::{Down, None, Up};
    const CTRL: InputCode = InputCode::Key(0x11);
    const A: InputCode = InputCode::Key(0x41);
    const B: InputCode = InputCode::Key(0x42);

    #[test]
    fn owned_input_every_partial_key_prefix_tracks_exactly_the_accepted_downs() {
        let events = [Down(CTRL), Down(A), Down(B), Up(B), Up(A), Up(CTRL)];
        let expected: &[&[InputCode]] = &[
            &[],
            &[CTRL],
            &[A, CTRL],
            &[B, A, CTRL],
            &[A, CTRL],
            &[CTRL],
            &[],
        ];
        for (accepted, expected) in expected.iter().enumerate() {
            let mut ledger = InputOwnership::default();
            ledger.validate(&events, |_| false).unwrap();
            ledger.record_accepted(&events, accepted, |_| false);
            assert_eq!(
                ledger.cleanup_plan(|_| false),
                *expected,
                "accepted={accepted}"
            );
        }
    }
    #[test]
    fn owned_input_mouse_move_does_not_shift_partial_acceptance_indexes() {
        let left = InputCode::Button(1);
        for (accepted, expected) in [(0, 0), (1, 0), (2, 1), (3, 1), (4, 0)] {
            let mut ledger = InputOwnership::default();
            ledger.record_accepted(&[None, Down(left), None, Up(left)], accepted, |_| false);
            assert_eq!(ledger.pending_count(), expected);
        }
    }
    #[test]
    fn owned_input_human_preheld_key_is_refused_before_any_down_is_owned() {
        let ledger = InputOwnership::default();
        assert!(ledger
            .validate(&[Down(CTRL), Down(A), Up(A), Up(CTRL)], |code| code == CTRL)
            .is_err());
        assert_eq!(ledger.pending_count(), 0);
        assert!(ledger.cleanup_plan(|_| false).is_empty());
    }
    #[test]
    fn owned_input_human_conflict_is_quarantined_then_reconciled() {
        let mut ledger = InputOwnership::default();
        ledger.record_accepted(&[Down(CTRL)], 1, |_| false);
        assert!(ledger.cleanup_plan(|code| code == CTRL).is_empty());
        assert!(ledger.cleanup_plan(|_| false).contains(&CTRL));
        assert!(ledger.validate(&[Up(CTRL)], |_| true).is_err());
        assert_eq!(ledger.cleanup_plan(|_| false), [CTRL]);
        ledger.record_accepted(&[Up(CTRL)], 1, |_| false);
        assert_eq!(ledger.pending_count(), 0);
    }
    #[test]
    fn owned_input_failed_or_filtered_cleanup_keeps_the_owned_state() {
        let mut ledger = InputOwnership::default();
        ledger.record_accepted(&[Down(CTRL)], 1, |_| false);
        ledger.record_accepted(&[Up(CTRL)], 0, |_| false);
        assert!(ledger.cleanup_plan(|_| false).contains(&CTRL));
        ledger.record_accepted(&[Up(CTRL)], 1, |_| true);
        assert!(ledger.cleanup_plan(|_| false).contains(&CTRL));
        ledger.record_accepted(&[Up(CTRL)], 1, |_| false);
        assert!(!ledger.cleanup_plan(|_| false).contains(&CTRL));
    }
    #[test]
    fn owned_input_pending_down_blocks_new_gestures_but_allows_its_own_cleanup() {
        let mut ledger = InputOwnership::default();
        ledger.record_accepted(&[Down(CTRL)], 1, |_| false);
        assert!(ledger.validate(&[None, Down(A), Up(A)], |_| false).is_err());
        assert!(ledger.validate(&[Up(CTRL)], |_| false).is_ok());
        assert!(ledger.validate(&[Up(B)], |_| false).is_err());
    }
    #[test]
    fn owned_input_unicode_units_keep_matching_up_without_affecting_physical_ctrl() {
        let unit = InputCode::Unicode(0x0103);
        let mut ledger = InputOwnership::default();
        ledger.record_accepted(&[Down(unit), Up(unit)], 1, |_| false);
        assert_eq!(ledger.cleanup_plan(|code| code == CTRL), [unit]);
        ledger.record_accepted(&[Up(unit)], 1, |_| false);
        assert_eq!(ledger.pending_count(), 0);
    }
}
