//! Real IOKit evidence; execute these tests on macOS. Linux cross-checking only
//! verifies their types, and must not be reported as executing IOKit.
#![cfg(target_os = "macos")]

use codevalanche_windows_power::{
    host_capabilities, platform_name, read_lid_close_action, LidCloseAction, PowerHold,
};

#[test]
fn macos_advertises_only_its_supported_power_authority() {
    assert_eq!(platform_name(), "macos");
    let capabilities = host_capabilities();
    assert!(capabilities.system_required_request);
    assert!(!capabilities.lid_policy_read);
    assert_eq!(read_lid_close_action(), LidCloseAction::Unreadable);
}

#[test]
fn iokit_can_acquire_and_release_an_idle_sleep_assertion() {
    let assertion =
        PowerHold::acquire("Codevalanche power authority test").expect("IOKit assertion");
    drop(assertion);
}
