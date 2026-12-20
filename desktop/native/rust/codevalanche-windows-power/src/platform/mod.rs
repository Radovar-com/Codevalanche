//! All compile-time platform selection for the power authority lives here.

use super::{HostCapabilities, LidCloseAction, PowerSource};
pub(crate) mod ledger;

#[cfg(any(target_os = "macos", test))]
mod assertion;
#[cfg(windows)]
#[path = "windows.rs"]
mod implementation;
#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod implementation;
#[cfg(not(any(windows, target_os = "macos")))]
#[path = "unsupported.rs"]
mod implementation;

pub(super) use implementation::{capabilities, read_lid_close_action, read_power_source, NAME};

/// A held idle-sleep request. Dropping it clears the request; process exit also
/// relinquishes the Windows handle or the macOS IOKit assertion.
pub struct PowerHold {
    #[cfg(windows)]
    handle: implementation::RequestHandle,
    #[cfg(target_os = "macos")]
    assertion: implementation::MacAssertion,
    #[cfg(not(any(windows, target_os = "macos")))]
    _private: (),
}

impl PowerHold {
    /// Holds idle-system sleep without preventing display or user-initiated sleep.
    pub fn acquire(reason: &str) -> Result<Self, String> {
        implementation::acquire(reason)
    }
}

impl Drop for PowerHold {
    fn drop(&mut self) {
        implementation::release(self);
    }
}
