//! The microphone opens without a WebView2 prompt (D69, 2026-09-06).
//!
//! wry answers `PermissionRequested` only for clipboard-read; every other
//! kind falls to WebView2's own permission bubble, which on the installed
//! 0.2.7006 never surfaced — the composer's recorder sat on "Opening the
//! microphone" with nothing to click. The main window carries only
//! Codevalanche's own pages (the user browser's tabs are separate webviews
//! with their own deny handler), so a microphone request here is the app's
//! dictation or voice mode asking for the device Windows already lets this
//! app use, and it is allowed. Every other permission kind keeps the default.

use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Controller, COREWEBVIEW2_PERMISSION_KIND,
        COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
    },
    PermissionRequestedEventHandler,
};

/// Installs the handler on the main Studio webview. Failures are logged as
/// boot events and never fail the window: a missing grant only means the
/// recorder falls back to its own deadline and message.
pub fn allow_microphone_for_studio(controller: &ICoreWebView2Controller) {
    // SAFETY: Called from with_webview on the controller's UI thread; the borrowed COM interface stays live.
    let core = match unsafe { controller.CoreWebView2() } {
        Ok(core) => core,
        Err(_) => {
            crate::logging::boot_event("window.microphone_grant", "unavailable", None);
            return;
        }
    };
    let mut token = 0i64;
    // SAFETY: The live Studio core is used on its UI thread. WebView2 retains the owned
    // handler; token and callback output locals are writable for each call.
    let installed = unsafe {
        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                let Some(args) = args else {
                    return Ok(());
                };
                let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                args.PermissionKind(&mut kind)?;
                if kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE {
                    args.SetState(COREWEBVIEW2_PERMISSION_STATE_ALLOW)?;
                }
                Ok(())
            })),
            &mut token,
        )
    };
    crate::logging::boot_event(
        "window.microphone_grant",
        if installed.is_ok() { "ok" } else { "failed" },
        None,
    );
}
