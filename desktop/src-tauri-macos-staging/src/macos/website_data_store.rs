//! Reading the OS version, so `isolation::plan_isolation` can refuse.
//!
//! wry decides between a named persistent store and the shared default store by
//! reading the OS version itself and falling back SILENTLY
//! (`wry-0.55.1/src/wkwebview/mod.rs:220-243`). Codevalanche cannot see that
//! decision and cannot influence it, so it makes its own — before any webview
//! is built — and refuses.
//!
//! Owner decision (2026-08-30): macOS 14 is the minimum supported version and
//! the named `data_store_identifier` path is the sole isolation implementation.
//! There is no second code path here, because a second code path is exactly the
//! silent degradation this file exists to prevent.

use objc2_foundation::NSProcessInfo;

use crate::isolation::{plan_isolation, IsolationPlan, IsolationRefusal, MacOsVersion};

/// The running macOS version, from `NSProcessInfo.operatingSystemVersion`.
///
/// Apple:
/// <https://developer.apple.com/documentation/foundation/nsprocessinfo/operatingsystemversion>
pub fn running_macos_version() -> MacOsVersion {
    let version = NSProcessInfo::processInfo().operatingSystemVersion();
    MacOsVersion {
        major: version.majorVersion.max(0) as u32,
        minor: version.minorVersion.max(0) as u32,
        patch: version.patchVersion.max(0) as u32,
    }
}

/// The isolation decision for the machine this process is running on.
///
/// Call ONCE at startup, before any user-browser webview is created. An `Err`
/// is a product-level refusal — the user browser does not open, and the reason
/// code `user_browser_isolation_unsupported_macos` is what the UI reports. It
/// is never a reason to build the webview without an identifier, because that
/// is precisely what puts every workspace in the shared default store.
pub fn resolve_isolation_plan() -> Result<IsolationPlan, IsolationRefusal> {
    plan_isolation(running_macos_version())
}
