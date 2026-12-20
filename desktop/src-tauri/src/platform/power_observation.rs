//! OS observations used by the power policy. Unknown data stays unknown.

#[cfg(windows)]
#[path = "power_observation_windows.rs"]
mod implementation;
#[cfg(target_os = "macos")]
#[path = "power_observation_macos.rs"]
mod implementation;
#[cfg(not(any(windows, target_os = "macos")))]
mod implementation {
    pub(super) fn system_idle_seconds() -> u64 {
        0
    }
    pub(super) fn read_power_status() -> Option<(u8, u8)> {
        None
    }
}

#[cfg(any(test, target_os = "macos"))]
#[path = "power_observation_policy.rs"]
mod policy;

pub fn idle_seconds() -> u64 {
    implementation::system_idle_seconds()
}

/// Source: 0 battery, 1 AC, 255 unknown; percentage: 0..=100 or 255 unknown.
pub fn power_status() -> Option<(u8, u8)> {
    implementation::read_power_status()
}
