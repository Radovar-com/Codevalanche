//! Quarantine metadata for user-browser downloads.
//!
//! A file an arbitrary web page handed to the embedded browser must reach the
//! user's disk carrying the same "downloaded from the internet" mark Safari
//! would give it, so Gatekeeper prompts on first open instead of the file
//! looking locally created.
//!
//! WebKit sets `com.apple.quarantine` for downloads it drives through
//! `WKDownloadDelegate`, but Codevalanche chooses the destination itself and
//! moves nothing afterwards, so the mark is asserted explicitly rather than
//! assumed. The public route is `NSURL`'s
//! `NSURLQuarantinePropertiesKey` resource value
//! (<https://developer.apple.com/documentation/foundation/nsurlquarantinepropertieskey>),
//! not the private `LSSetItemAttribute` path — the cutover design forbids
//! private-API dependencies.

use std::path::Path;

use objc2::runtime::AnyObject;
use objc2_foundation::{NSDictionary, NSString, NSURLQuarantinePropertiesKey, NSURL};

#[derive(Debug, PartialEq, Eq)]
pub enum QuarantineError {
    /// The path could not be expressed as a file URL.
    InvalidPath,
    /// `setResourceValue:forKey:error:` reported a failure.
    SetResourceValueFailed(String),
}

/// Mark one completed download as quarantined.
///
/// Passing an EMPTY properties dictionary is the documented way to ask the
/// system to apply its default quarantine properties; the agent name and the
/// originating URL are filled in by LaunchServices. Failure is reported, never
/// swallowed: an unquarantined download is a security-relevant outcome and the
/// ledger records it as such.
pub fn mark_download_quarantined(path: &Path) -> Result<(), QuarantineError> {
    let path_string = NSString::from_str(&path.to_string_lossy());
    let url = NSURL::fileURLWithPath_isDirectory(&path_string, false);
    let properties: objc2::rc::Retained<NSDictionary<NSString, AnyObject>> = NSDictionary::new();
    unsafe { url.setResourceValue_forKey_error(Some(&properties), NSURLQuarantinePropertiesKey) }
        .map_err(|error| {
            QuarantineError::SetResourceValueFailed(error.localizedDescription().to_string())
        })
}
