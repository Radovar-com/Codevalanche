//! The Studio window keeps no form autofill (24 Nov 2026, drum-25).
//!
//! WebView2's general autofill saved every message sent from the composer
//! into the profile's `EBWebView/Default/Web Data`, so a chat removed with
//! Delete chat still left its words there. The main window carries only
//! Codevalanche's own pages and no form there needs a browser suggestion, so
//! autofill and password saving are turned off, and what earlier versions
//! saved is cleared at each start. Quick Ask shares the Studio's browser
//! store and follows the same rule. The user browser's tabs are separate
//! webviews and keep their own behaviour.

use webview2_com::{
    ClearBrowsingDataCompletedHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, ICoreWebView2Profile2, ICoreWebView2Settings4, ICoreWebView2_13,
        COREWEBVIEW2_BROWSING_DATA_KINDS_GENERAL_AUTOFILL, COREWEBVIEW2_BROWSING_DATA_KINDS_PASSWORD_AUTOSAVE,
    },
};
use windows::core::Interface;

/// Turns autofill off on the Studio webview and clears what it already holds.
/// Returns false when the runtime is too old for either step; nothing fails
/// the window.
pub fn forget_studio_autofill(controller: &ICoreWebView2Controller) -> bool {
    // SAFETY: Called from with_webview on the controller's UI thread; the borrowed COM interface stays live.
    let Ok(core) = (unsafe { controller.CoreWebView2() }) else { return false };
    // SAFETY: Same thread and live core as above; each call only reads or sets a flag.
    let settings_off = unsafe {
        core.Settings()
            .and_then(|settings| settings.cast::<ICoreWebView2Settings4>())
            .and_then(|settings| {
                settings.SetIsGeneralAutofillEnabled(false)?;
                settings.SetIsPasswordAutosaveEnabled(false)
            })
            .is_ok()
    };
    // SAFETY: Same thread and live core; WebView2 retains the owned completion handler.
    let cleared = unsafe {
        core.cast::<ICoreWebView2_13>()
            .and_then(|core| core.Profile())
            .and_then(|profile| profile.cast::<ICoreWebView2Profile2>())
            .and_then(|profile| {
                profile.ClearBrowsingData(
                    COREWEBVIEW2_BROWSING_DATA_KINDS_GENERAL_AUTOFILL | COREWEBVIEW2_BROWSING_DATA_KINDS_PASSWORD_AUTOSAVE,
                    &ClearBrowsingDataCompletedHandler::create(Box::new(|_| Ok(()))),
                )
            })
            .is_ok()
    };
    settings_off && cleared
}

#[cfg(test)]
mod tests {
    /// Autofill is a setting of each webview, not of the store: every webview
    /// opened on the Studio's browser store that has a text field turns it off
    /// (the Computer Use windows have none).
    #[test]
    fn every_webview_with_a_field_on_the_studio_store_turns_autofill_off() {
        for (name, source) in [("window/mod.rs", include_str!("mod.rs")), ("quick_ask.rs", include_str!("../desktop_integration/quick_ask.rs"))] {
            assert!(source.contains("studio_autofill::forget_studio_autofill(&webview.controller())"), "{name}");
        }
    }
}
